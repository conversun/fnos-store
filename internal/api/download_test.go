package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"fnos-store/internal/config"
	"fnos-store/internal/core"
	"fnos-store/internal/source"
)

func TestManualDownload(t *testing.T) {
	const base = "https://github.com/conversun/fnos-apps/releases/download/"
	const appURL = base + "fnmonitor/v2.42.46/fnmonitor_2.42.46_arm.fpk"
	const storeURL = base + "fnos-apps-store/v1.9.17/fnos-apps-store_1.9.17_arm.fpk"
	reg := core.NewRegistry()
	reg.Merge([]core.Manifest{{AppName: "fnos-apps-store", Version: "1.9.16"}}, []source.RemoteApp{
		{AppName: "fnmonitor.appstore", FpkURL: appURL},
		{AppName: "unavailable", ReleaseTag: "unavailable/v1"},
		{AppName: "fnos-apps-store", Version: "1.9.17", FpkURL: storeURL},
	}, nil)
	manager := config.NewManager(t.TempDir())
	s := NewServer(Config{
		AppCenter: &stubAppCenter{upgradeBlocked: true}, Registry: reg, ConfigMgr: manager,
		StoreApp: "fnos-apps-store", GatewayMode: true,
	})
	get := func(path string, admin bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, gatewayPrefix+"/api/"+path, nil)
		if admin {
			req.Header.Set("X-Trim-Userid", "1000")
			req.Header.Set("X-Trim-Isadmin", "true")
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		return w
	}
	var list appsListResponse
	if err := json.Unmarshal(get("apps", true).Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Apps) != 2 || list.UpgradeAllowed {
		t.Fatalf("expected two apps and blocked upgrades, got %+v", list)
	}
	for _, app := range list.Apps {
		if app.DownloadAvailable != (app.AppName == "fnmonitor.appstore") {
			t.Errorf("wrong download availability for %s", app.AppName)
		}
	}
	var store storeUpdateResponse
	if err := json.Unmarshal(get("store-update", true).Body.Bytes(), &store); err != nil || !store.DownloadAvailable || !store.HasUpdate {
		t.Fatalf("store update: %+v, err=%v", store, err)
	}
	for mirror, prefix := range map[string]string{"direct": "", "ghfast": "https://ghfast.top/"} {
		cfg := manager.Get()
		cfg.Mirror = mirror
		if err := manager.SaveConfig(cfg); err != nil {
			t.Fatal(err)
		}
		for id, url := range map[string]string{"fnmonitor.appstore": appURL, "fnos-apps-store": storeURL} {
			w := get("apps/"+id+"/download", true)
			if w.Code != http.StatusFound || w.Header().Get("Location") != prefix+url || w.Header().Get("Cache-Control") != "no-store" {
				t.Errorf("download %s via %s: %d %v", id, mirror, w.Code, w.Header())
			}
		}
	}
	if w := get("apps/fnmonitor.appstore/download", false); w.Code != http.StatusUnauthorized {
		t.Errorf("anonymous download returned %d", w.Code)
	}
	for _, id := range []string{"unknown", "unavailable"} {
		if w := get("apps/"+id+"/download", true); w.Code != http.StatusNotFound {
			t.Errorf("missing package %s returned %d", id, w.Code)
		}
	}
}
