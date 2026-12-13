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
	"sync"
	"testing"
	"time"
)

func TestPackageConfirmationPreflight(t *testing.T) {
	for _, operation := range []struct {
		name, infoRoute, taskRoute, versionKey string
		installed                              bool
	}{
		{"install", routeInstallInfo, routeInstallTask, "version", false},
		{"upgrade", routeUpdateInfo, routeUpdateTask, "updateVersion", true},
	} {
		for _, tc := range []struct {
			name, verificationJSON string
			requiresConfirmation   bool
		}{
			{"required", `,"packageVerification":{"requiresConfirmation":true}`, true},
			{"allowed", `,"packageVerification":{"requiresConfirmation":false}`, false},
			{"legacy", "", false},
		} {
			t.Run(operation.name+"/"+tc.name, func(t *testing.T) {
				root := t.TempDir()
				stagedPath := filepath.Join(root, "appcenter-downloads", "example-1.2.3-tpk")
				cliMarker := filepath.Join(root, "cli-called")
				a := &LinuxAppCenter{CLIPath: writeFakeCLI(t, cliMarker)}
				wantInfoBody := map[string]string{
					"appName":            "example",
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
						fmt.Fprintf(w, `{"code":0,"data":{"status":2,"appName":"example","version":"1.2.3","packageType":"app","installed":%t,"path":%q}}`, operation.installed, stagedPath)
					case operation.infoRoute:
						var body map[string]string
						if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !maps.Equal(body, wantInfoBody) {
							t.Errorf("info body = %v, error = %v, want %v", body, err, wantInfoBody)
						}
						fmt.Fprintf(w, `{"code":0,"data":{"wizardInfo":{"hasWizard":true,"installedVolumeID":2}%s}}`, tc.verificationJSON)
					case operation.taskRoute:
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
				fpkPath := filepath.Join(root, "example.fpk")
				wizard, err := a.FetchWizard(ctx, fpkPath)
				if err != nil {
					t.Fatalf("FetchWizard: %v", err)
				}
				if wizard.RequiresPackageConfirmation != tc.requiresConfirmation || !wizard.HasWizard || wizard.InstallVolumeID != 2 {
					t.Errorf("FetchWizard = %+v, want requires confirmation=%t, has wizard=true, volume=2", wizard, tc.requiresConfirmation)
				}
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
				if _, err := os.Stat(stagedPath); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("staged package after FetchWizard: stat error = %v, want missing", err)
				}

				if operation.installed {
					err = a.UpgradeFpk(ctx, fpkPath, nil)
				} else {
					err = a.InstallFpkWithWizard(ctx, fpkPath, 1, nil)
				}
				if tc.requiresConfirmation {
					if !errors.Is(err, ErrPackageConfirmationRequired) {
						t.Errorf("%s = %v, want ErrPackageConfirmationRequired", operation.name, err)
					}
				} else if err != nil {
					t.Errorf("%s = %v, want success", operation.name, err)
				}

				wantRoutes := []string{
					routeDownloadTask, routeDownloadStatus, operation.infoRoute,
					routeDownloadTask, routeDownloadStatus, operation.infoRoute,
				}
				if !tc.requiresConfirmation {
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
