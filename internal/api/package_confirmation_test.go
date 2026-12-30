package api

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"fnos-store/internal/config"
	"fnos-store/internal/core"
	"fnos-store/internal/platform"
)

func confirmationTestPipeline(t *testing.T, stub *stubAppCenter) (*installPipeline, core.AppInfo, *sseStream, *httptest.ResponseRecorder) {
	t.Helper()
	t.Setenv("DOCKER_MIRROR", "")

	var compressed bytes.Buffer
	gz := gzip.NewWriter(&compressed)
	tw := tar.NewWriter(gz)
	manifest := "appname = demo\nversion = 1.0.0\n"
	if err := tw.WriteHeader(&tar.Header{Name: "manifest", Mode: 0o644, Size: int64(len(manifest))}); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprint(tw, manifest); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	packages := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(compressed.Bytes())
	}))
	t.Cleanup(packages.Close)

	manager := config.NewManager(t.TempDir())
	cfg := manager.Get()
	cfg.Mirror = "direct"
	cfg.InstallVolume = 1
	if err := manager.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	stub.appVolIdx = 1
	stub.appVolFound = true
	stub.volumes = []platform.VolumeInfo{{Index: 1, FreeBytes: 1 << 20}}

	app := core.AppInfo{AppName: "demo", DownloadURL: packages.URL + "/demo.fpk"}
	recorder := httptest.NewRecorder()
	stream, err := newSSEStream(recorder, httptest.NewRequest(http.MethodPost, "/", nil), app.AppName)
	if err != nil {
		t.Fatal(err)
	}
	return &installPipeline{
		ac:        stub,
		configMgr: manager,
		queue:     NewOperationQueue(),
		downloads: core.NewDownloader(t.TempDir()),
	}, app, stream, recorder
}

func TestSelfUpdateStopsBeforeRestartWhenPackageNeedsConfirmation(t *testing.T) {
	stub := &stubAppCenter{wizard: &platform.AppWizard{RequiresPackageConfirmation: true}}
	p, app, stream, recorder := confirmationTestPipeline(t, stub)

	p.runSelfUpdate(context.Background(), stream, app)

	body := recorder.Body.String()
	if !strings.Contains(body, `"code":"package_confirmation_required"`) {
		t.Fatalf("missing manual confirmation error in %s", body)
	}
	if strings.Contains(body, `"step":"self_update"`) || stub.nUpgradeFpk != 0 {
		t.Fatalf("started an update despite pending confirmation: %s", body)
	}
}

func TestPackageRiskIsBoundToOnePost(t *testing.T) {
	const header = "X-FNOS-Package-Confirmation"
	fp := strings.Repeat("a", 64)
	for _, tc := range []struct {
		name     string
		headers  []string
		accepted bool
	}{
		{"missing", nil, false},
		{"explicit", []string{fp}, true},
		{"ambiguous", []string{fp, fp}, false},
		{"malformed", []string{"yes"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/?signatureConfirmation="+fp, nil)
			for _, value := range tc.headers {
				r.Header.Add(header, value)
			}
			expected := ""
			if tc.accepted {
				expected = fp
			}
			got := packageOperationContext(r, "demo")
			want := platform.WithPackageConfirmation(r.Context(), "demo", expected)
			if !reflect.DeepEqual(got, want) {
				t.Fatal("unexpected package confirmation context")
			}
		})
	}
}

func TestSelfUpdateReportsCurrentPackageRisk(t *testing.T) {
	risk := &platform.PackageRisk{AppName: "demo", Version: "1.0.0", Fingerprint: strings.Repeat("a", 64), Status: "unsigned", Reason: "signature_missing"}
	stub := &stubAppCenter{wizard: &platform.AppWizard{RequiresPackageConfirmation: true, PackageRisk: risk}}
	p, app, stream, recorder := confirmationTestPipeline(t, stub)
	p.runSelfUpdate(context.Background(), stream, app)
	for _, line := range strings.Split(recorder.Body.String(), "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var event progressPayload
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &event); err != nil {
			t.Fatal(err)
		}
		if event.Code == "package_confirmation_required" && reflect.DeepEqual(event.PackageRisk, risk) &&
			!strings.Contains(event.Message, risk.Fingerprint) && stub.nUpgradeFpk == 0 {
			return
		}
	}
	t.Fatal("expected a structured package confirmation before self-update")
}

type stagedWizardAppCenter struct {
	*stubAppCenter
	fetchErr error
}

func (s *stagedWizardAppCenter) FetchWizard(ctx context.Context, fpkPath string) (*platform.AppWizard, error) {
	if s.fetchErr != nil {
		return nil, s.fetchErr
	}
	return s.stubAppCenter.FetchWizard(ctx, fpkPath)
}

func TestSelfUpdateStopsBeforeRestartOnPackagePreflightError(t *testing.T) {
	stub := &stubAppCenter{}
	p, app, stream, recorder := confirmationTestPipeline(t, stub)
	p.ac = &stagedWizardAppCenter{stubAppCenter: stub, fetchErr: fmt.Errorf("当前 fnOS 版本与此安装包不兼容")}

	p.runSelfUpdate(context.Background(), stream, app)

	body := recorder.Body.String()
	if !strings.Contains(body, "当前 fnOS 版本与此安装包不兼容") || strings.Contains(body, `"step":"self_update"`) || stub.nUpgradeFpk != 0 {
		t.Fatalf("expected preflight to block the update before restart, got %s", body)
	}
}

func TestDockerPackagePreflightRunsBeforeExtractionAndTask(t *testing.T) {
	for _, op := range []string{"install", "update"} {
		t.Run(op, func(t *testing.T) {
			for _, tc := range []struct {
				name     string
				wizard   *platform.AppWizard
				fetchErr error
				wantBody string
			}{
				{
					name:     "confirmation",
					wizard:   &platform.AppWizard{RequiresPackageConfirmation: true},
					wantBody: `"code":"package_confirmation_required"`,
				},
				{
					name:     "preflight-error",
					fetchErr: fmt.Errorf("当前 fnOS 版本与此安装包不兼容"),
					wantBody: "当前 fnOS 版本与此安装包不兼容",
				},
				{
					name:     "legacy-no-wizard",
					wantBody: "提交时检查失败",
				},
			} {
				t.Run(tc.name, func(t *testing.T) {
					bin := t.TempDir()
					marker := filepath.Join(bin, "tar-called")
					t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
					t.Setenv("TEST_FPK_TAR_MARKER", marker)
					if err := os.WriteFile(filepath.Join(bin, "tar"), []byte("#!/bin/sh\n: > \"$TEST_FPK_TAR_MARKER\"\nexit 1\n"), 0o755); err != nil {
						t.Fatal(err)
					}

					lateErr := fmt.Errorf("提交时检查失败")
					stub := &stubAppCenter{wizard: tc.wizard, installWizardErr: lateErr, upgradeErr: lateErr}
					p, app, stream, recorder := confirmationTestPipeline(t, stub)
					p.ac = &stagedWizardAppCenter{stubAppCenter: stub, fetchErr: tc.fetchErr}
					app.AppType = "docker"
					p.runStandard(context.Background(), stream, op, app, nil, func(context.Context) error {
						t.Fatal("refreshed after blocked operation")
						return nil
					})

					if body := recorder.Body.String(); !strings.Contains(body, tc.wantBody) {
						t.Fatalf("expected %q in %s", tc.wantBody, body)
					}
					_, err := os.Stat(marker)
					tasks := stub.nInstallWizard + stub.nUpgradeFpk
					if tc.wizard != nil || tc.fetchErr != nil {
						if !os.IsNotExist(err) || tasks != 0 {
							t.Fatalf("blocked package reached extraction or task: stat=%v tasks=%d", err, tasks)
						}
					} else if err != nil || tasks != 1 {
						t.Fatalf("legacy package did not reach extraction and task: stat=%v tasks=%d", err, tasks)
					}
				})
			}
		})
	}
}

func TestInstallAndUpgradeExposePackageConfirmationError(t *testing.T) {
	for _, op := range []string{"install", "update"} {
		t.Run(op, func(t *testing.T) {
			stub := &stubAppCenter{
				upgradeErr:       platform.ErrPackageConfirmationRequired,
				installWizardErr: platform.ErrPackageConfirmationRequired,
			}
			p, app, stream, recorder := confirmationTestPipeline(t, stub)

			p.runStandard(context.Background(), stream, op, app, nil, func(context.Context) error {
				t.Fatal("refreshed after blocked operation")
				return nil
			})

			if body := recorder.Body.String(); !strings.Contains(body, `"code":"package_confirmation_required"`) {
				t.Fatalf("missing manual confirmation error in %s", body)
			}
			if stub.nInstallWizard+stub.nUpgradeFpk != 1 || stub.nInstallFpk != 0 || stub.nInstallLocal != 0 {
				t.Fatal("expected one operation attempt with no fallback after confirmation was requested")
			}
		})
	}
}

type confirmationPlatformAppCenter struct {
	*stubAppCenter
}

func (s *confirmationPlatformAppCenter) UpgradeCapability() platform.UpgradeCapability {
	return platform.UpgradeCapability{PlatformVersion: "1.2.1202"}
}

func TestInstallDoesNotFallBackWhenPackageConfirmationCannotBeChecked(t *testing.T) {
	stub := &stubAppCenter{daemonInstallDown: true}
	p, app, stream, recorder := confirmationTestPipeline(t, stub)
	p.ac = &confirmationPlatformAppCenter{stubAppCenter: stub}

	p.runStandard(context.Background(), stream, "install", app, nil, func(context.Context) error {
		t.Fatal("refreshed after blocked operation")
		return nil
	})

	body := recorder.Body.String()
	if !strings.Contains(body, "无法检查安装包是否需要签名确认") || strings.Contains(body, `"step":"downloading"`) {
		t.Fatalf("expected the daemon check to stop the install before download, got %s", body)
	}
	if stub.nInstallWizard != 0 || stub.nInstallFpk != 0 || stub.nInstallLocal != 0 {
		t.Fatal("submitted install even though confirmation could not be checked")
	}
}
