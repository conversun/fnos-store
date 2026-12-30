//go:build linux

package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPackageConfirmationPreflight(t *testing.T) {
	type preflightCase struct {
		name, wizardFields, infoFields string
		wizardVolume                   int
		requiresConfirmation           bool
		wantBlock                      string
		root                           bool
		noSelectedVolume               bool
		platformVersion                string
	}
	for _, operation := range []struct {
		name, infoRoute, taskRoute, versionKey string
		installed                              bool
	}{
		{"install", routeInstallInfo, routeInstallTask, "version", false},
		{"upgrade", routeUpdateInfo, routeUpdateTask, "updateVersion", true},
	} {
		regularWizardFields := `,"installType":"volume","installedVolumeID":2`
		if operation.installed {
			regularWizardFields += `,"installedType":"volume"`
		}
		cases := []preflightCase{
			{
				name: "required", wizardFields: `,"installedVolumeID":2`, wizardVolume: 2,
				infoFields: `,"packageVerification":{"requiresConfirmation":true}`,
				wantBlock:  "请在系统应用中心手动确认安装包签名", requiresConfirmation: true,
			},
			{
				name: "unsigned", wizardFields: `,"installedVolumeID":2`, wizardVolume: 2,
				infoFields: `,"packageVerification":{"status":"unsigned","reason":"signature_missing","requiresConfirmation":true,"fingerprint":"never-show-fingerprint"}`,
				wantBlock:  "安装包未签名", requiresConfirmation: true,
			},
			{
				name: "incompatible", wizardFields: `,"installedVolumeID":2`, wizardVolume: 2,
				infoFields: `,"constraint":{"isSystemVersionMatch":false,"osMinVersion":"1.2.1203","osMaxVersion":"1.3.0"},"packageVerification":{"status":"unsigned","requiresConfirmation":true}`,
				wantBlock:  "当前 fnOS 版本与此安装包不兼容（支持 1.2.1203 至 1.3.0）",
			},
			{
				name: "missing-dep", wizardFields: `,"installedVolumeID":2`, wizardVolume: 2,
				infoFields: `,"constraint":{"isSystemVersionMatch":true,"dependencyApps":[{"appName":"nodejs_v22","isInstalled":false,"isMatch":false,"canInstall":true}]},"relation":{"dependencyApps":[{"name":"Node.js v22","appName":"nodejs_v22","isInstalled":false}]},"packageVerification":{"requiresConfirmation":true}`,
				wantBlock:  "nodejs_v22（缺少应用）",
			},
			{
				name: "dep-version", wizardFields: `,"installedVolumeID":2`, wizardVolume: 2,
				infoFields: `,"constraint":{"dependencyApps":[{"appName":"nodejs_v22","isInstalled":true,"isMatch":false}]}`,
				wantBlock:  "nodejs_v22（版本不兼容）",
			},
			{
				name: "matched-dep", wizardFields: `,"installedVolumeID":2`, wizardVolume: 2,
				infoFields: `,"constraint":{"dependencyApps":[{"appName":"nodejs_v22","isInstalled":true,"isMatch":true}]}`,
			},
			{
				name: "reverse-dep", wizardFields: `,"installedVolumeID":2`, wizardVolume: 2,
				infoFields: `,"constraint":{"dependencyApps":[{"appName":"nodejs_v22"}],"dependentApps":{"isDependency":true}},"relation":{"dependencyApps":[{"appName":"nodejs_v22","isInstalled":false}]}`,
			},
			{
				name: "regular", wizardFields: regularWizardFields, wizardVolume: 2,
				infoFields:      `,"constraint":{"isSystemVersionMatch":true},"packageVerification":{"status":"verified","requiresConfirmation":false}`,
				platformVersion: "1.2.1202",
			},
			{name: "legacy", wizardFields: `,"installedVolumeID":2`, wizardVolume: 2},
			{
				name: "modern-missing-verification", wizardFields: regularWizardFields, wizardVolume: 2,
				platformVersion: "1.2.1202", requiresConfirmation: true, wantBlock: "系统应用中心手动确认",
			},
			{
				name: "unknown-type", wizardFields: `,"installType":"other","installedVolumeID":2`, wizardVolume: 2,
				wantBlock: "安装类型不受支持",
			},
		}
		if operation.installed {
			cases = append(cases,
				preflightCase{name: "root", wizardFields: `,"installType":"root","installedType":"root","installedVolumeID":2`, wizardVolume: 2, root: true},
				preflightCase{name: "root-zero", wizardFields: `,"installType":"root","installedType":"root","installedVolumeID":0`, wantBlock: "当前的数据存储卷"},
				preflightCase{name: "root-missing", wizardFields: `,"installType":"root","installedType":"root"`, wantBlock: "当前的数据存储卷"},
				preflightCase{name: "volume-zero", wizardFields: `,"installType":"volume","installedType":"volume","installedVolumeID":0`, wantBlock: "当前的数据存储卷"},
				preflightCase{
					name: "unknown-to-root", wizardFields: `,"installType":"root","installedVolumeID":2`, wizardVolume: 2,
					wantBlock: "当前的安装类型，已中止升级",
				},
				preflightCase{
					name: "unknown-to-volume", wizardFields: `,"installType":"volume","installedVolumeID":2`, wizardVolume: 2,
					wantBlock: "当前的安装类型，已中止升级",
				},
				preflightCase{
					name: "root-to-volume", wizardFields: `,"installType":"volume","installedType":"root","installedVolumeID":2`, wizardVolume: 2,
					wantBlock: "更新需要在系统目录和存储卷之间迁移",
				},
				preflightCase{
					name: "volume-to-root", wizardFields: `,"installType":"root","installedType":"volume","installedVolumeID":2`, wizardVolume: 2,
					wantBlock: "更新需要在系统目录和存储卷之间迁移",
				},
			)
		} else {
			cases = append(cases,
				preflightCase{name: "root", wizardFields: `,"installType":"root","installedType":"","installedVolumeID":0`, root: true},
				preflightCase{name: "no-selected-volume", wizardFields: `,"installType":"root","installedVolumeID":0`, noSelectedVolume: true},
			)
		}
		for _, tc := range cases {
			t.Run(operation.name+"/"+tc.name, func(t *testing.T) {
				const appName = "fnos-store-preflight-test-example"
				root := t.TempDir()
				stagedPath := filepath.Join(root, "appcenter-downloads", appName+"-1.2.3-tpk")
				cliMarker := filepath.Join(root, "cli-called")
				platformVersion := tc.platformVersion
				if platformVersion == "" {
					platformVersion = "1.2.1201"
				}
				a := &LinuxAppCenter{
					CLIPath:     writeFakeCLI(t, cliMarker),
					versionPath: writePlatformVersion(t, platformVersion),
				}
				wantInfoBody := map[string]string{
					"appName":            appName,
					operation.versionKey: "1.2.3",
					"packageType":        "app",
					"language":           "zh-CN",
				}

				var mu sync.Mutex
				var routes []string
				startFakeDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					mu.Lock()
					routes = append(routes, r.URL.Path)
					mu.Unlock()
					if r.Method != http.MethodPost {
						t.Errorf("%s used %s, want POST", r.URL.Path, r.Method)
					}
					switch r.URL.Path {
					case routeDownloadTask:
						if err := os.MkdirAll(stagedPath, 0o755); err != nil {
							t.Errorf("create staged copy: %v", err)
							http.Error(w, "staging failed", http.StatusInternalServerError)
							return
						}
						fmt.Fprint(w, `{"code":0,"data":{"downloadTaskId":"download-1"}}`)
					case routeDownloadStatus:
						fmt.Fprintf(w, `{"code":0,"data":{"status":2,"appName":%q,"version":"1.2.3","packageType":"app","installed":%t,"path":%q}}`, appName, operation.installed, stagedPath)
					case operation.infoRoute:
						var body map[string]string
						if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !maps.Equal(body, wantInfoBody) {
							t.Errorf("info body = %v, error = %v, want %v", body, err, wantInfoBody)
						}
						fmt.Fprintf(w, `{"code":0,"data":{"wizardInfo":{"hasWizard":true,"wizardContent":[{"name":"example"}]%s}%s}}`, tc.wizardFields, tc.infoFields)
					case operation.taskRoute:
						var body struct {
							SystemParameters map[string]any `json:"systemParameters"`
						}
						dataVolume := float64(1)
						if operation.installed {
							dataVolume = 2
						}
						installVolume := dataVolume
						if tc.root {
							installVolume = 0
						}
						want := map[string]any{
							"agreedToProtocol": true,
							"installVolumeID":  installVolume,
							"dataVolumeId":     dataVolume,
							"immediateStart":   false,
						}
						if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !maps.Equal(body.SystemParameters, want) {
							t.Errorf("systemParameters = %v, error = %v, want %v", body.SystemParameters, err, want)
						}
						fmt.Fprint(w, `{"code":0,"data":{"taskId":"task-1"}}`)
					case routeCommonStatus:
						fmt.Fprint(w, `{"code":0,"data":{"status":2}}`)
					default:
						t.Errorf("unexpected daemon route: %s", r.URL.Path)
						http.NotFound(w, r)
					}
				}))

				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				ctx = WithPackageConfirmation(ctx, appName, "")
				fpkPath := filepath.Join(root, "example.fpk")
				wizard, err := a.FetchWizard(ctx, fpkPath)
				if err != nil {
					t.Fatalf("FetchWizard: %v", err)
				}
				wantWizard := tc.wantBlock == "" || tc.requiresConfirmation
				if wizard.RequiresPackageConfirmation != tc.requiresConfirmation || wizard.HasWizard != wantWizard || wizard.InstallVolumeID != tc.wizardVolume {
					t.Errorf("FetchWizard = %+v, want requires confirmation=%t, has wizard=%t, volume=%d", wizard, tc.requiresConfirmation, wantWizard, tc.wizardVolume)
				}
				checkPreflightError(t, wizard.PreflightError(), tc.wantBlock, tc.requiresConfirmation)
				encoded, err := json.Marshal(wizard)
				if err != nil {
					t.Fatal(err)
				}
				var fields map[string]json.RawMessage
				if err := json.Unmarshal(encoded, &fields); err != nil {
					t.Fatal(err)
				}
				wantConfirmationJSON := ""
				if tc.requiresConfirmation {
					wantConfirmationJSON = "true"
				}
				if got := string(fields["requires_package_confirmation"]); got != wantConfirmationJSON {
					t.Errorf("serialized confirmation = %q, want %q", got, wantConfirmationJSON)
				}
				if got := len(fields["content"]) > 0; got != wantWizard {
					t.Errorf("wizard JSON %s, want form content=%t", encoded, wantWizard)
				}
				if strings.Contains(string(encoded), "never-show-fingerprint") {
					t.Errorf("wizard JSON exposed a signing fingerprint: %s", encoded)
				}
				if _, err := os.Stat(stagedPath); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("staged package after FetchWizard: stat error = %v, want missing", err)
				}

				if operation.installed {
					err = a.UpgradeFpk(ctx, fpkPath, nil)
				} else {
					selectedVolume := 1
					if tc.noSelectedVolume {
						selectedVolume = 0
					}
					err = a.InstallFpkWithWizard(ctx, fpkPath, selectedVolume, nil)
				}
				wantBlock := tc.wantBlock
				if tc.noSelectedVolume {
					wantBlock = "未指定数据存储卷"
				}
				checkPreflightError(t, err, wantBlock, tc.requiresConfirmation)

				wantRoutes := []string{
					routeDownloadTask, routeDownloadStatus, operation.infoRoute,
					routeDownloadTask, routeDownloadStatus,
				}
				if !tc.noSelectedVolume {
					wantRoutes = append(wantRoutes, operation.infoRoute)
				}
				if wantBlock == "" {
					wantRoutes = append(wantRoutes, operation.taskRoute, routeCommonStatus)
				}
				mu.Lock()
				if !slices.Equal(routes, wantRoutes) {
					t.Errorf("daemon routes = %v, want %v", routes, wantRoutes)
				}
				mu.Unlock()
				if _, err := os.Stat(stagedPath); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("staged package after %s: stat error = %v, want missing", operation.name, err)
				}
				if _, err := os.Stat(cliMarker); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("legacy CLI marker: stat error = %v, want missing", err)
				}
			})
		}
	}
}

func TestPackageConfirmationUsesCurrentPackage(t *testing.T) {
	const appName = "fnos-store-confirmation-test"
	const version = "1.2.3"
	fingerprint := strings.Repeat("a", 64)
	changed := strings.Repeat("b", 64)
	unsigned := func(token string) string {
		return fmt.Sprintf(`,"packageVerification":{"status":"unsigned","reason":"signature_missing","requiresConfirmation":true,"fingerprint":%q}`, token)
	}
	for _, operation := range []struct {
		name, infoRoute, taskRoute string
		installed                  bool
	}{
		{"install", routeInstallInfo, routeInstallTask, false},
		{"upgrade", routeUpdateInfo, routeUpdateTask, true},
	} {
		for _, tc := range []struct {
			name, consent, app, infoFields string
			block, wantFingerprint         string
			confirmationError              bool
			invalidVolume                  bool
			rejected                       bool
		}{
			{name: "no consent", infoFields: unsigned(fingerprint), block: "安装包未签名", wantFingerprint: fingerprint, confirmationError: true},
			{name: "exact consent", app: appName, consent: fingerprint, infoFields: unsigned(fingerprint)},
			{name: "staged package changed", app: appName, consent: fingerprint, infoFields: unsigned(changed), block: "安装包未签名", wantFingerprint: changed, confirmationError: true},
			{name: "case matters", app: appName, consent: strings.ToUpper(fingerprint), infoFields: unsigned(fingerprint), block: "安装包未签名", wantFingerprint: fingerprint, confirmationError: true},
			{name: "fingerprint missing", app: appName, consent: fingerprint, infoFields: unsigned(""), block: "系统应用中心手动确认", confirmationError: true},
			{name: "verification missing", app: appName, consent: fingerprint, block: "系统应用中心手动确认", confirmationError: true},
			{name: "package became verified", app: appName, consent: fingerprint, infoFields: `,"packageVerification":{"status":"verified","requiresConfirmation":false}`, block: "系统应用中心手动确认", confirmationError: true},
			{name: "different app", app: "another-app", consent: fingerprint, infoFields: unsigned(fingerprint), block: "安装包与请求的应用不一致"},
			{name: "different app without consent", app: "another-app", infoFields: `,"packageVerification":{"status":"verified","requiresConfirmation":false}`, block: "安装包与请求的应用不一致"},
			{name: "failed constraint", app: appName, consent: fingerprint, infoFields: unsigned(fingerprint) + `,"constraint":{"isSystemVersionMatch":false}`, block: "不兼容"},
			{name: "missing volume", app: appName, consent: fingerprint, infoFields: unsigned(fingerprint), invalidVolume: true},
			{name: "daemon refuses consent", app: appName, consent: fingerprint, infoFields: unsigned(fingerprint), block: "系统应用中心手动确认", confirmationError: true, rejected: true},
		} {
			t.Run(operation.name+"/"+tc.name, func(t *testing.T) {
				stagedPath := filepath.Join(t.TempDir(), "appcenter-downloads", "fake-tpk")
				var mu sync.Mutex
				var routes []string
				infoCalls := 0
				startFakeDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					mu.Lock()
					defer mu.Unlock()
					routes = append(routes, r.URL.Path)
					switch r.URL.Path {
					case routeDownloadTask:
						if err := os.MkdirAll(stagedPath, 0o755); err != nil {
							t.Errorf("create staged copy: %v", err)
							http.Error(w, "staging failed", http.StatusInternalServerError)
							return
						}
						fmt.Fprint(w, `{"code":0,"data":{"downloadTaskId":"download-1"}}`)
					case routeDownloadStatus:
						fmt.Fprintf(w, `{"code":0,"data":{"status":2,"appName":%q,"version":%q,"packageType":"app","installed":%t,"path":%q}}`,
							appName, version, operation.installed, stagedPath)
					case operation.infoRoute:
						infoCalls++
						fields := unsigned(fingerprint)
						volume := 2
						if infoCalls > 2 {
							fields = tc.infoFields
							if tc.invalidVolume {
								volume = 0
							}
						}
						fmt.Fprintf(w, `{"code":0,"data":{"wizardInfo":{"appName":%q,"hasWizard":true,"installType":"volume","installedType":"volume","installedVolumeID":%d}%s}}`,
							appName, volume, fields)
					case operation.taskRoute:
						var body struct {
							SystemParameters struct {
								SignatureConfirmation string `json:"signatureConfirmation"`
								InstallVolumeID       int    `json:"installVolumeID"`
								DataVolumeID          int    `json:"dataVolumeId"`
							} `json:"systemParameters"`
						}
						if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
							t.Error("cannot decode task body")
						}
						if body.SystemParameters.SignatureConfirmation != fingerprint {
							t.Error("task lacks the exact signature confirmation string")
						}
						if body.SystemParameters.InstallVolumeID != 2 || body.SystemParameters.DataVolumeID != 2 {
							t.Error("task used the wrong volume")
						}
						if tc.rejected {
							fmt.Fprintf(w, `{"code":10900,"msg":%q}`, "signature confirmation rejected: "+fingerprint)
							return
						}
						fmt.Fprint(w, `{"code":0,"data":{"taskId":"task-1"}}`)
					case routeCommonStatus:
						fmt.Fprint(w, `{"code":0,"data":{"status":2}}`)
					default:
						t.Errorf("unexpected daemon route: %s", r.URL.Path)
						http.NotFound(w, r)
					}
				}))

				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				a := &LinuxAppCenter{versionPath: writePlatformVersion(t, "1.2.1202")}
				fpkPath := filepath.Join(t.TempDir(), "example.fpk")
				wizard, err := a.FetchWizard(ctx, fpkPath)
				if err != nil {
					t.Fatalf("FetchWizard: %v", err)
				}
				wantRisk := PackageRisk{Fingerprint: fingerprint, Status: "unsigned", Reason: "signature_missing", AppName: appName, Version: version}
				if !wizard.RequiresPackageConfirmation || !wizard.HasWizard || wizard.PackageRisk == nil || *wizard.PackageRisk != wantRisk {
					t.Fatal("wizard did not offer confirmation for the staged unsigned package")
				}
				err = wizard.PreflightError()
				if risk := PackageRiskFromError(err); !errors.Is(err, ErrPackageConfirmationRequired) || risk == nil || *risk != wantRisk {
					t.Fatal("wizard preflight error did not include the package risk")
				}
				encoded, err := json.Marshal(wizard)
				if err != nil {
					t.Fatal(err)
				}
				var fields struct {
					Risk map[string]string `json:"package_risk"`
				}
				if err := json.Unmarshal(encoded, &fields); err != nil || !maps.Equal(fields.Risk, map[string]string{
					"fingerprint": fingerprint, "status": "unsigned", "reason": "signature_missing", "appname": appName, "version": version,
				}) {
					t.Fatal("wizard JSON did not include the complete package risk")
				}
				wizard, err = a.FetchWizard(WithPackageConfirmation(ctx, appName, fingerprint), fpkPath)
				if err != nil || !wizard.HasWizard || wizard.RequiresPackageConfirmation || wizard.PackageRisk != nil || wizard.PreflightError() != nil {
					t.Fatalf("wizard still requires confirmation after exact consent: %v", err)
				}

				if tc.app != "" {
					ctx = WithPackageConfirmation(ctx, tc.app, tc.consent)
				}
				block := tc.block
				if operation.installed {
					err = a.UpgradeFpk(ctx, fpkPath, nil)
					if tc.invalidVolume {
						block = "当前的数据存储卷"
					}
				} else {
					volume := 2
					if tc.invalidVolume {
						volume = 0
						block = "未指定数据存储卷"
					}
					err = a.InstallFpkWithWizard(ctx, fpkPath, volume, nil)
				}
				checkPreflightError(t, err, block, tc.confirmationError)
				if err != nil && (strings.Contains(err.Error(), fingerprint) || strings.Contains(err.Error(), changed)) {
					t.Error("error string exposed a fingerprint")
				}
				risk := PackageRiskFromError(err)
				if tc.wantFingerprint == "" {
					if risk != nil {
						t.Error("error offered an unexpected package risk")
					}
				} else {
					wantRisk.Fingerprint = tc.wantFingerprint
					if risk == nil || *risk != wantRisk {
						t.Error("error did not offer confirmation for the current staged package")
					}
				}

				wantRoutes := []string{
					routeDownloadTask, routeDownloadStatus, operation.infoRoute,
					routeDownloadTask, routeDownloadStatus, operation.infoRoute,
					routeDownloadTask, routeDownloadStatus,
				}
				if !tc.invalidVolume || operation.installed {
					wantRoutes = append(wantRoutes, operation.infoRoute)
				}
				if block == "" || tc.rejected {
					wantRoutes = append(wantRoutes, operation.taskRoute)
				}
				if block == "" {
					wantRoutes = append(wantRoutes, routeCommonStatus)
				}
				mu.Lock()
				if !slices.Equal(routes, wantRoutes) {
					t.Errorf("daemon routes = %v, want %v", routes, wantRoutes)
				}
				mu.Unlock()
				if _, err := os.Stat(stagedPath); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("staged package after %s: stat error = %v, want missing", operation.name, err)
				}
			})
		}
	}
}

func TestMalformedOrUnsupportedPackageVerificationRequiresManualConfirmation(t *testing.T) {
	fingerprint := strings.Repeat("a", 64)
	for name, raw := range map[string]string{
		"null":                   `null`,
		"empty":                  `{}`,
		"wrong shape":            `[]`,
		"invalid flag":           `{"status":"verified","requiresConfirmation":"false"}`,
		"missing flag":           `{"status":"verified"}`,
		"unknown status":         `{"status":"unknown","requiresConfirmation":false}`,
		"contradictory verified": `{"status":"verified","reason":"signature_missing","requiresConfirmation":false}`,
		"contradictory unsigned": fmt.Sprintf(`{"status":"unsigned","reason":"signature_missing","requiresConfirmation":false,"fingerprint":%q}`, fingerprint),
		"unsupported reason":     fmt.Sprintf(`{"status":"unsigned","reason":"another_reason","requiresConfirmation":true,"fingerprint":%q}`, fingerprint),
		"unsupported status":     fmt.Sprintf(`{"status":"invalid","reason":"signature_missing","requiresConfirmation":true,"fingerprint":%q}`, fingerprint),
		"invalid fingerprint":    `{"status":"unsigned","reason":"signature_missing","requiresConfirmation":true,"fingerprint":"short-fingerprint"}`,
	} {
		t.Run(name, func(t *testing.T) {
			info := infoResponse{PackageVerification: json.RawMessage(raw)}
			staged := &StagedPackage{AppName: "example", Version: "1.2.3"}
			for _, consent := range []string{"", fingerprint, "short-fingerprint"} {
				submit, err := info.signatureConfirmation(staged, packageConfirmation{appName: staged.AppName, fingerprint: consent})
				if submit != "" || !errors.Is(err, ErrPackageConfirmationRequired) || PackageRiskFromError(err) != nil {
					t.Error("verification should require manual confirmation")
				}
			}
		})
	}
}

func writePlatformVersion(t *testing.T, version string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "version")
	if err := os.WriteFile(path, []byte(version+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func checkPreflightError(t *testing.T, err error, want string, confirmation bool) {
	t.Helper()
	if want == "" {
		if err != nil {
			t.Errorf("preflight error = %v, want success", err)
		}
		return
	}
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Errorf("preflight error = %v, want %q", err, want)
	}
	if errors.Is(err, ErrPackageConfirmationRequired) != confirmation {
		t.Errorf("preflight error = %v, want confirmation=%t", err, confirmation)
	}
	if err != nil && strings.Contains(err.Error(), "never-show-fingerprint") {
		t.Errorf("preflight error exposed a signing fingerprint: %v", err)
	}
}
