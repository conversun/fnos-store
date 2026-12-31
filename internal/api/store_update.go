package api

import (
	"net/http"
	"path/filepath"

	"fnos-store/internal/core"
)

func (s *Server) handleGetStoreUpdate(w http.ResponseWriter, _ *http.Request) {
	if s.storeApp == "" {
		writeAPIError(w, http.StatusNotFound, "store app not configured")
		return
	}

	app, ok := s.getRegistryApp(s.storeApp)
	if !ok {
		writeJSON(w, http.StatusOK, storeUpdateResponse{
			CurrentVersion: s.storeVersion(),
		})
		return
	}

	hasUpdate := app.Status == core.AppStatusUpdateAvailable
	available := ""
	if hasUpdate {
		available = app.FpkVersion
		if available == "" {
			available = app.LatestVersion
		}
	}

	writeJSON(w, http.StatusOK, storeUpdateResponse{
		CurrentVersion:    s.storeVersion(),
		AvailableVersion:  available,
		HasUpdate:         hasUpdate,
		DownloadAvailable: app.DownloadURL != "",
	})
}

func (s *Server) handlePostStoreUpdate(w http.ResponseWriter, r *http.Request) {
	if s.storeApp == "" {
		writeAPIError(w, http.StatusNotFound, "store app not configured")
		return
	}

	app, ok := s.getRegistryApp(s.storeApp)
	if !ok {
		writeAPIError(w, http.StatusNotFound, "store app not found in registry")
		return
	}

	// A stale registry can offer the CURRENT version as an update (observed
	// during the 1.9.6 rollout: the self-update happily re-installed 1.9.5
	// onto itself). Re-installing the same bytes is wasted work at best, so
	// refuse unless the target is strictly newer.
	target := app.FpkVersion
	if target == "" {
		target = app.LatestVersion
	}
	if target != "" {
		if current := s.storeVersion(); current != "" && core.CompareFpkVersions(target, current) <= 0 {
			writeAPIError(w, http.StatusBadRequest, "已是最新版本（"+current+"），无需更新")
			return
		}
	}

	s.runSelfUpdate(w, r, app)
}

func (s *Server) storeVersion() string {
	app, ok := s.getRegistryApp(s.storeApp)
	if ok && app.InstalledVersion != "" {
		return app.InstalledVersion
	}

	// Fallback: read version directly from local manifest
	if s.appsDir != "" && s.storeApp != "" {
		manifestPath := filepath.Join(s.appsDir, s.storeApp, "manifest")
		if m, err := core.ParseManifest(manifestPath); err == nil {
			if m.Version != "" {
				return m.Version
			}
			if m.FpkVersion != "" {
				return m.FpkVersion
			}
		}
	}
	return "dev"
}
