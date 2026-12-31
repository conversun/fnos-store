package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"fnos-store/internal/config"
	"fnos-store/internal/core"
	"fnos-store/internal/platform"
	"fnos-store/internal/source"
)

func (s *Server) handleListApps(w http.ResponseWriter, r *http.Request) {
	apps := s.listRegistryApps()
	cfg := s.configMgr.Get()
	respApps := make([]appResponse, 0, len(apps))
	for _, app := range apps {
		if s.storeApp != "" && app.AppName == s.storeApp {
			continue
		}
		status := ""
		if app.Installed {
			status = s.getRuntimeStatus(app.AppName)
			if status == "" {
				status = "stopped"
			}
		}

		releaseURL := ""
		if app.ReleaseTag != "" {
			releaseURL = fmt.Sprintf("https://github.com/conversun/fnos-apps/releases/tag/%s", app.ReleaseTag)
		}

		hasUpdate := app.Status == core.AppStatusUpdateAvailable
		updateIgnored := false
		if hasUpdate && cfg.IsAppIgnored(app.AppName) {
			hasUpdate = false
			updateIgnored = true
		}

		availableVersion := ""
		if (hasUpdate || updateIgnored) && app.FpkVersion != "" {
			availableVersion = app.FpkVersion
		}

		// #312: installed per the on-disk scan but absent from the daemon's
		// authoritative list — the half-registered residue state the cleanup
		// entry exists for.
		halfRegistered := app.Installed && s.daemonMissing(app.AppName)

		respApps = append(respApps, appResponse{
			AppName:             app.AppName,
			DisplayName:         app.DisplayName,
			Description:         app.Description,
			Installed:           app.Installed,
			InstalledVersion:    app.InstalledVersion,
			LatestVersion:       app.LatestVersion,
			InstalledFpkVersion: app.InstalledFpkVersion,
			AvailableVersion:    availableVersion,
			HasUpdate:           hasUpdate,
			UpdateIgnored:       updateIgnored,
			Platform:            app.Platform,
			ReleaseURL:          releaseURL,
			ReleaseNotes:        "",
			Status:              status,
			ServicePort:         app.ServicePort,
			Homepage:            app.HomepageURL,
			IconURL:             app.IconURL,
			UpdatedAt:           app.UpdatedAt,
			DownloadCount:       app.DownloadCount,
			DownloadAvailable:   app.DownloadURL != "",
			AppType:             app.AppType,
			Category:            app.Category,
			PostInstallNote:     app.PostInstallNote,
			HalfRegistered:      halfRegistered,
			ThirdParty:          app.ThirdParty,
			SourceURL:           app.SourceURL,
			LinkOnly:            app.LinkOnly,
		})
	}

	upgradeCap := s.ac.UpgradeCapability()
	writeJSON(w, http.StatusOK, appsListResponse{
		UpgradeAllowed:       upgradeCap.Allowed,
		UpgradeBlockedReason: upgradeCap.Reason,
		Apps:                 respApps,
		LastCheck:            formatTimestamp(s.getLastCheck()),
	})
}

func (s *Server) handleIgnoreUpdate(w http.ResponseWriter, r *http.Request) {
	appName := r.PathValue("appname")
	if appName == "" {
		writeAPIError(w, http.StatusBadRequest, "missing app name")
		return
	}

	cfg := s.configMgr.Get()
	if cfg.IsAppIgnored(appName) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}

	cfg.IgnoredApps = append(cfg.IgnoredApps, appName)
	if err := s.configMgr.SaveConfig(cfg); err != nil {
		writeAPIError(w, http.StatusInternalServerError, err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleUnignoreUpdate(w http.ResponseWriter, r *http.Request) {
	appName := r.PathValue("appname")
	if appName == "" {
		writeAPIError(w, http.StatusBadRequest, "missing app name")
		return
	}

	cfg := s.configMgr.Get()
	filtered := make([]string, 0, len(cfg.IgnoredApps))
	for _, name := range cfg.IgnoredApps {
		if name != appName {
			filtered = append(filtered, name)
		}
	}
	cfg.IgnoredApps = filtered

	if err := s.configMgr.SaveConfig(cfg); err != nil {
		writeAPIError(w, http.StatusInternalServerError, err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleDownloadFpk(w http.ResponseWriter, r *http.Request) {
	appName := r.PathValue("appname")
	if appName == "" {
		writeAPIError(w, http.StatusBadRequest, "missing app name")
		return
	}

	found, ok := s.getRegistryApp(appName)
	if !ok {
		writeAPIError(w, http.StatusNotFound, "app not found")
		return
	}
	if found.DownloadURL == "" {
		writeAPIError(w, http.StatusNotFound, "no download available")
		return
	}

	cfg := s.configMgr.Get()
	// The same link can point at a different revision or mirror after a refresh.
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, config.GitHubDownloadURLs(cfg, found.DownloadURL)[0], http.StatusFound)
}

func (s *Server) handleReloadApps(w http.ResponseWriter, r *http.Request) {
	stream, err := newSSEStream(w, r, "")
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, "streaming not supported")
		return
	}

	src, ok := s.source.(*source.FNOSAppsSource)
	if !ok {
		_ = stream.sendError("unsupported source type")
		return
	}

	onProgress := func(p source.FetchProgress) {
		var msg string
		switch p.Status {
		case "trying":
			msg = fmt.Sprintf("正在使用 %s 加速...", p.Mirror)
		case "failed":
			msg = fmt.Sprintf("%s 连接失败", p.Mirror)
		case "success":
			msg = fmt.Sprintf("通过 %s 加载成功", p.Mirror)
		}
		_ = stream.sendProgress(progressPayload{Step: p.Status, Message: msg})
	}

	remoteApps, fetchErr := src.FetchAppsWithProgress(r.Context(), onProgress)
	if fetchErr != nil {
		_ = stream.sendProgress(progressPayload{
			Step:    "error",
			Message: "所有加速节点均无法连接，请更换加速节点或检查网络",
		})
		return
	}

	_ = s.refreshRecommended(r.Context())
	if err := s.mergeCatalog(remoteApps); err != nil {
		_ = stream.sendError(err.Error())
		return
	}
	s.refreshRuntimeStatus()

	apps := s.listRegistryApps()
	_ = stream.sendProgress(progressPayload{
		Step:    "done",
		Message: fmt.Sprintf("加载完成，共 %d 款应用", len(apps)),
	})
}

// handleGetWizard returns an app's install-time form definition, so the UI can
// ask the same questions the native App Center does before installing.
//
// Apps declare this in their package (fnos/wizard/install). Most have none;
// those that do need a token, password or path would otherwise start up
// misconfigured because the store silently accepted defaults.
func (s *Server) handleGetWizard(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	appName := r.PathValue("appname")
	if appName == "" {
		writeAPIError(w, http.StatusBadRequest, "appname is required")
		return
	}
	app, ok := s.getRegistryApp(appName)
	if !ok {
		writeAPIError(w, http.StatusNotFound, "app not found")
		return
	}
	if app.Installed {
		writeAPIError(w, http.StatusBadRequest, "应用已安装，请使用更新功能")
		return
	}
	if app.DownloadURL == "" {
		writeAPIError(w, http.StatusNotFound, "no download available")
		return
	}

	// Without the catalog's copy, finding out whether an app has a form takes
	// its whole package, so clients that can show progress ask for a stream.
	var stream *sseStream
	if strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		var err error
		if stream, err = newSSEStream(w, r, appName); err != nil {
			writeAPIError(w, http.StatusInternalServerError, err.Error())
			return
		}
	}
	reply := func(wizard any) {
		if stream != nil {
			_ = stream.sendProgress(progressPayload{Step: "wizard", Wizard: wizard})
			return
		}
		writeJSON(w, http.StatusOK, wizard)
	}

	if wizard := catalogWizard(app); wizard != nil {
		reply(wizard)
		return
	}

	wizard, err := s.pipeline.fetchWizard(platform.WithPackageConfirmation(r.Context(), appName, ""), stream, app)
	if err != nil {
		// A wizard lookup failure must not block installing: fall back to
		// "no wizard" so the user can still install with defaults, exactly as
		// before this feature existed.
		reply(map[string]any{
			"appname": appName, "has_wizard": false, "error": err.Error(),
		})
		return
	}
	reply(wizard)
}

// catalogWizard answers from the catalog, sparing the user the wait for the
// package. Signature and dependency checks still run on the real package
// during the install. It returns nil when the catalog has no usable answer.
func catalogWizard(app core.AppInfo) *platform.AppWizard {
	var steps []json.RawMessage
	if json.Unmarshal(app.InstallWizard, &steps) != nil || steps == nil {
		return nil
	}
	wizard := &platform.AppWizard{AppName: app.AppName, Version: app.LatestVersion, HasWizard: len(steps) > 0}
	if wizard.HasWizard {
		wizard.Content = app.InstallWizard
	}
	return wizard
}
