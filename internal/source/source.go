package source

import "context"

// RemoteApp represents an app available from a remote source.
type RemoteApp struct {
	AppName         string
	DisplayName     string
	Version         string
	Description     string
	HomepageURL     string
	UpdatedAt       string
	ReleaseTag      string
	FilePrefix      string
	FpkVersion      string
	ServicePort     int
	ServicePortSpec string
	Platforms       []string
	FpkURL          string
	IconURL         string
	DownloadCount   int
	AppType         string
	Category        string
	Source          string
	PostInstallNote string

	// The fields below are set for apps published by other authors.
	ThirdParty bool
	SourceURL  string
	// LinkOnly marks a listing with no package the store can identify.
	LinkOnly bool
	SHA256   string
	Size     int64
}

// Source provides access to a remote app catalog.
type Source interface {
	// Name returns the identifier of this source (e.g., "fnos-apps").
	Name() string

	// FetchApps retrieves all available apps from this source.
	FetchApps(ctx context.Context) ([]RemoteApp, error)
}
