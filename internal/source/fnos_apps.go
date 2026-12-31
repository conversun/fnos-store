package source

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"fnos-store/internal/config"
	"fnos-store/internal/platform"
)

const (
	defaultAppsJSONURL = "https://raw.githubusercontent.com/conversun/fnos-apps/main/apps.json"
	githubReleaseBase  = "https://github.com/conversun/fnos-apps/releases/download"
)

type FNOSAppsSource struct {
	fetcher   catalogFetcher
	appsURL   string
	cachePath string
	localPath string
	platform  string
	name      string
	configMgr *config.Manager
	cacheMu   sync.Mutex
}

type appsJSONPayload struct {
	Apps        []appsJSONEntry `json:"apps"`
	GeneratedAt time.Time       `json:"generated_at"`
}

type appsCatalog struct {
	apps        []RemoteApp
	generatedAt time.Time
}

type appsJSONEntry struct {
	AppName         string   `json:"appname"`
	DisplayName     string   `json:"display_name"`
	Description     string   `json:"description"`
	HomepageURL     string   `json:"homepage_url"`
	UpdatedAt       string   `json:"updated_at"`
	Version         string   `json:"version"`
	FpkVersion      string   `json:"fpk_version"`
	ReleaseTag      string   `json:"release_tag"`
	FilePrefix      string   `json:"file_prefix"`
	ServicePort     int      `json:"service_port"`
	ServicePortSpec string   `json:"service_port_spec,omitempty"`
	IconURL         string   `json:"icon_url"`
	DownloadCount   int      `json:"download_count"`
	AppType         string   `json:"app_type"`
	Category        string   `json:"category"`
	Platforms       []string `json:"platforms"`
	PostInstallNote string   `json:"post_install_note,omitempty"`

	InstallWizard json.RawMessage `json:"install_wizard,omitempty"`
}

func NewFNOSAppsSource(cachePath, localPath string, cfgMgr *config.Manager) *FNOSAppsSource {
	return &FNOSAppsSource{
		fetcher:   newCatalogFetcher(),
		appsURL:   defaultAppsJSONURL,
		cachePath: cachePath,
		localPath: localPath,
		platform:  platform.DetectPlatform(),
		name:      "fnos-apps",
		configMgr: cfgMgr,
	}
}

func (s *FNOSAppsSource) Name() string {
	if s.name == "" {
		return "fnos-apps"
	}
	return s.name
}

func (s *FNOSAppsSource) offlineIconPrefix() string {
	// The cache and local file contain only the raw catalog, so use the
	// configured mirror for their icons.
	cfg := catalogConfig(s.configMgr)
	return config.GitHubMirrorPrefix(cfg.Mirror, cfg)
}

func (s *FNOSAppsSource) FetchApps(ctx context.Context) ([]RemoteApp, error) {
	return s.FetchAppsWithProgress(ctx, nil)
}

func (s *FNOSAppsSource) FetchAppsWithProgress(ctx context.Context, onProgress ProgressFunc) ([]RemoteApp, error) {
	cached, _ := s.readCache()
	decode := func(raw []byte, prefix string) (appsCatalog, error) {
		catalog, err := s.decodeApps(raw, prefix)
		if err == nil && catalog.generatedAt.Before(cached.generatedAt) {
			return appsCatalog{}, errors.New("镜像应用目录早于本地缓存")
		}
		return catalog, err
	}
	catalog, raw, err := fetchCatalog(ctx, s.fetcher, catalogConfig(s.configMgr), s.appsURL, decode, onProgress)
	if err == nil {
		return s.rememberCatalog(catalog, raw), nil
	}

	cached, cacheErr := s.readCache()
	if cacheErr == nil {
		return cached.apps, nil
	}

	if local, localErr := s.readLocal(); localErr == nil {
		return local, nil
	}

	return nil, fmt.Errorf("获取远程应用列表失败：%w", err)
}

func (s *FNOSAppsSource) decodeApps(raw []byte, prefix string) (appsCatalog, error) {
	var payload appsJSONPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return appsCatalog{}, fmt.Errorf("解析 apps.json 失败：%w", err)
	}
	if payload.Apps == nil {
		return appsCatalog{}, errors.New("apps.json 缺少应用列表")
	}

	apps := make([]RemoteApp, 0, len(payload.Apps))
	for _, item := range payload.Apps {
		if !s.supportsPlatform(item.Platforms) {
			continue
		}

		// Incomplete catalog entries can still describe an installed app.
		// Only advertise downloads when we can identify the exact asset.
		directURL := ""
		if item.ReleaseTag != "" && item.FilePrefix != "" && item.FpkVersion != "" {
			directURL = fmt.Sprintf("%s/%s/%s_%s_%s.fpk",
				githubReleaseBase, item.ReleaseTag, item.FilePrefix, item.FpkVersion, s.platform)
		}

		app := RemoteApp{
			AppName:         item.AppName,
			DisplayName:     item.DisplayName,
			Version:         item.Version,
			Description:     item.Description,
			HomepageURL:     item.HomepageURL,
			UpdatedAt:       item.UpdatedAt,
			ReleaseTag:      item.ReleaseTag,
			FilePrefix:      item.FilePrefix,
			FpkVersion:      item.FpkVersion,
			ServicePort:     item.ServicePort,
			ServicePortSpec: item.ServicePortSpec,
			Platforms:       item.Platforms,
			FpkURL:          directURL,
			DownloadCount:   item.DownloadCount,
			AppType:         item.AppType,
			Category:        item.Category,
			Source:          s.Name(),
			PostInstallNote: item.PostInstallNote,
			InstallWizard:   item.InstallWizard,
		}

		if item.IconURL != "" {
			app.IconURL = prefix + item.IconURL
		}

		apps = append(apps, app)
	}

	return appsCatalog{apps: apps, generatedAt: payload.GeneratedAt}, nil
}

func (s *FNOSAppsSource) supportsPlatform(platforms []string) bool {
	if platforms == nil {
		return true
	}
	return slices.Contains(platforms, s.platform)
}

func (s *FNOSAppsSource) rememberCatalog(catalog appsCatalog, raw []byte) []RemoteApp {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	// A concurrent refresh may have saved a newer catalog while this one
	// was fetching. Keep the cached snapshot if that happened.
	if cached, err := s.readCache(); err == nil && catalog.generatedAt.Before(cached.generatedAt) {
		return cached.apps
	}
	_ = s.writeCache(raw)
	return catalog.apps
}

func (s *FNOSAppsSource) writeCache(raw []byte) error {
	if s.cachePath == "" {
		return nil
	}

	cacheDir := filepath.Dir(s.cachePath)
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return fmt.Errorf("create cache dir %q: %w", cacheDir, err)
	}

	tmp, err := os.CreateTemp(cacheDir, ".apps-*.json")
	if err != nil {
		return fmt.Errorf("create apps cache temp file: %w", err)
	}
	defer os.Remove(tmp.Name())
	_, writeErr := tmp.Write(raw)
	closeErr := tmp.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		return fmt.Errorf("write apps cache %q: %w", s.cachePath, err)
	}
	return os.Rename(tmp.Name(), s.cachePath)
}

func (s *FNOSAppsSource) readCache() (appsCatalog, error) {
	if s.cachePath == "" {
		return appsCatalog{}, errors.New("cache path is empty")
	}

	raw, err := os.ReadFile(s.cachePath)
	if err != nil {
		return appsCatalog{}, fmt.Errorf("read apps cache %q: %w", s.cachePath, err)
	}

	catalog, err := s.decodeApps(raw, s.offlineIconPrefix())
	if err != nil {
		return appsCatalog{}, fmt.Errorf("decode cached apps: %w", err)
	}

	return catalog, nil
}

func (s *FNOSAppsSource) readLocal() ([]RemoteApp, error) {
	if s.localPath == "" {
		return nil, errors.New("local path is empty")
	}

	raw, err := os.ReadFile(s.localPath)
	if err != nil {
		return nil, fmt.Errorf("read local apps %q: %w", s.localPath, err)
	}

	catalog, err := s.decodeApps(raw, s.offlineIconPrefix())
	if err != nil {
		return nil, fmt.Errorf("decode local apps %q: %w", s.localPath, err)
	}

	return s.rememberCatalog(catalog, raw), nil
}
