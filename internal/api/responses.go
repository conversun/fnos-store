package api

import "fnos-store/internal/diagnostics"

type appResponse struct {
	AppName          string `json:"appname"`
	DisplayName      string `json:"display_name"`
	Description      string `json:"description,omitempty"`
	Installed        bool   `json:"installed"`
	InstalledVersion string `json:"installed_version"`
	LatestVersion    string `json:"latest_version"`
	// InstalledFpkVersion / AvailableVersion are the package versions the update
	// decision is actually made on. InstalledVersion / LatestVersion are upstream
	// strings from two different producers and can disagree (headscale reports
	// installed 0.29.7 against catalog 0.29.3 while both are 0.29.3-rN packages),
	// so clients should prefer this pair whenever both sides are present.
	InstalledFpkVersion string `json:"installed_fpk_version,omitempty"`
	AvailableVersion    string `json:"available_version,omitempty"`
	HasUpdate           bool   `json:"has_update"`
	UpdateIgnored       bool   `json:"update_ignored,omitempty"`
	Platform            string `json:"platform"`
	ReleaseURL          string `json:"release_url"`
	ReleaseNotes        string `json:"release_notes"`
	Status              string `json:"status"`
	ServicePort         int    `json:"service_port,omitempty"`
	Homepage            string `json:"homepage,omitempty"`
	IconURL             string `json:"icon_url,omitempty"`
	UpdatedAt           string `json:"updated_at,omitempty"`
	DownloadCount       int    `json:"download_count"`
	DownloadAvailable   bool   `json:"download_available"`
	AppType             string `json:"app_type,omitempty"`
	Category            string `json:"category,omitempty"`
	PostInstallNote     string `json:"post_install_note,omitempty"`
	// HalfRegistered marks an installed-by-scan app the daemon no longer knows
	// (#312): uninstall dead-ends with 10300 and the card offers 清理残留 instead.
	HalfRegistered bool `json:"half_registered,omitempty"`
	// ThirdParty apps are published by other authors and installed from their
	// own releases. LinkOnly entries have no package the store can install.
	ThirdParty bool   `json:"third_party,omitempty"`
	SourceURL  string `json:"source_url,omitempty"`
	LinkOnly   bool   `json:"link_only,omitempty"`
}

type cleanupResponse struct {
	Removed    []string `json:"removed"`
	DockerNote string   `json:"docker_note,omitempty"`
	Warning    string   `json:"warning,omitempty"`
}

type appsListResponse struct {
	// UpgradeAllowed is false on fnOS builds where an in-store update would
	// destroy the app (see platform.UpgradeCapability). The UI uses it to
	// point users at manual install UP FRONT, instead of offering an update
	// button that always fails.
	UpgradeAllowed       bool   `json:"upgrade_allowed"`
	UpgradeBlockedReason string `json:"upgrade_blocked_reason,omitempty"`

	Apps      []appResponse `json:"apps"`
	LastCheck string        `json:"last_check"`
}

type recommendedAppResponse struct {
	Name          string `json:"name"`
	DisplayName   string `json:"display_name"`
	Description   string `json:"description"`
	SourceURL     string `json:"source_url"`
	GitHubRepo    string `json:"github_repo,omitempty"`
	LatestVersion string `json:"latest_version,omitempty"`
	UpdatedAt     string `json:"updated_at,omitempty"`
}

type recommendedListResponse struct {
	Apps []recommendedAppResponse `json:"apps"`
}

type checkResponse struct {
	Status           string `json:"status"`
	Checked          int    `json:"checked"`
	UpdatesAvailable int    `json:"updates_available"`
	Warning          string `json:"warning,omitempty"`
}

type statusResponse struct {
	Status    string        `json:"status"`
	Busy      bool          `json:"busy"`
	Operation string        `json:"operation"`
	AppName   string        `json:"appname"`
	StartedAt string        `json:"started_at"`
	LastCheck string        `json:"last_check"`
	Platform  string        `json:"platform"`
	ActiveOps []QueueStatus `json:"active_operations,omitempty"`
}

type storeUpdateResponse struct {
	CurrentVersion    string `json:"current_version"`
	AvailableVersion  string `json:"available_version,omitempty"`
	HasUpdate         bool   `json:"has_update"`
	DownloadAvailable bool   `json:"download_available"`
}

type appLogsResponse struct {
	AppName    string   `json:"appname"`
	LogLines   []string `json:"log_lines"`
	Source     string   `json:"source"`
	Containers []string `json:"containers,omitempty"`
}

type diagnosticResponse struct {
	Report   diagnostics.DiagnosticReport `json:"report"`
	IssueURL string                       `json:"issue_url"`
}

type errorResponse struct {
	Error string `json:"error"`
}
