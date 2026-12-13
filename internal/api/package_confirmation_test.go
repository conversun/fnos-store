package api

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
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
