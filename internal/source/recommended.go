package source

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"fnos-store/internal/config"
)

const defaultRecommendedJSONURL = "https://raw.githubusercontent.com/conversun/fnos-apps/main/recommended.json"

type RecommendedApp struct {
	Name          string `json:"name"`
	DisplayName   string `json:"display_name"`
	Description   string `json:"description"`
	SourceURL     string `json:"source_url"`
	GitHubRepo    string `json:"github_repo"`
	LatestVersion string `json:"latest_version"`
	UpdatedAt     string `json:"updated_at"`
	Category      string `json:"category"`
	// Package is resolved from the author's release by fnos-apps CI. Entries
	// without one can only be opened in the browser.
	Package *RecommendedPackage `json:"package"`
}

type RecommendedPackage struct {
	AppName         string                     `json:"appname"`
	Version         string                     `json:"version"`
	FpkVersion      string                     `json:"fpk_version"`
	AppType         string                     `json:"app_type"`
	ServicePort     int                        `json:"service_port"`
	ServicePortSpec string                     `json:"service_port_spec"`
	Files           map[string]RecommendedFile `json:"files"`
}

type RecommendedFile struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`

	InstallWizard json.RawMessage `json:"install_wizard,omitempty"`
}

var (
	packageNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	sha256Pattern      = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func (f RecommendedFile) valid() bool {
	return strings.HasPrefix(f.URL, "https://github.com/") && strings.HasSuffix(f.URL, ".fpk") &&
		sha256Pattern.MatchString(f.SHA256)
}

// MergeRecommended appends third-party apps to the main catalog. The main
// catalog wins when both carry an app, and packages built only for another
// architecture are left out.
func MergeRecommended(apps []RemoteApp, recommended []RecommendedApp, platform string) []RemoteApp {
	merged := slices.Clone(apps)
	seen := make(map[string]bool, len(apps)+len(recommended))
	for _, app := range apps {
		seen[app.AppName] = true
	}
	for _, r := range recommended {
		app := RemoteApp{
			AppName:     r.Name,
			DisplayName: r.DisplayName,
			Description: r.Description,
			Version:     r.LatestVersion,
			UpdatedAt:   r.UpdatedAt,
			Category:    r.Category,
			Source:      "recommended",
			ThirdParty:  true,
			SourceURL:   r.SourceURL,
			LinkOnly:    true,
		}
		if p := r.Package; p != nil && packageNamePattern.MatchString(p.AppName) && len(p.Files) > 0 {
			file, ok := p.Files[platform]
			if !ok {
				continue
			}
			if file.valid() {
				app.AppName = p.AppName
				app.Version = p.Version
				app.FpkVersion = p.FpkVersion
				app.AppType = p.AppType
				app.ServicePort = p.ServicePort
				app.ServicePortSpec = p.ServicePortSpec
				app.Platforms = slices.Sorted(maps.Keys(p.Files))
				app.FpkURL = file.URL
				app.SHA256 = file.SHA256
				app.Size = file.Size
				app.InstallWizard = file.InstallWizard
				app.LinkOnly = false
			}
		}
		// The slug check covers entries that were later packaged here.
		if app.AppName == "" || seen[app.AppName] || seen[r.Name] {
			continue
		}
		seen[app.AppName] = true
		merged = append(merged, app)
	}
	return merged
}

type recommendedPayload struct {
	Apps []RecommendedApp `json:"apps"`
}

type RecommendedSource struct {
	fetcher        catalogFetcher
	recommendedURL string
	cachePath      string
	localPath      string
	configMgr      *config.Manager
}

func NewRecommendedSource(cachePath, localPath string, cfgMgr *config.Manager) *RecommendedSource {
	return &RecommendedSource{
		fetcher:        newCatalogFetcher(),
		recommendedURL: defaultRecommendedJSONURL,
		cachePath:      cachePath,
		localPath:      localPath,
		configMgr:      cfgMgr,
	}
}

func (s *RecommendedSource) FetchRecommendedApps(ctx context.Context) ([]RecommendedApp, error) {
	decode := func(raw []byte, _ string) ([]RecommendedApp, error) {
		return s.decodeRecommended(raw)
	}
	apps, raw, err := fetchCatalog(ctx, s.fetcher, catalogConfig(s.configMgr), s.recommendedURL, decode, nil)
	if err == nil {
		_ = s.writeCache(raw)
		return apps, nil
	}

	if cached, err := s.readCache(); err == nil {
		return cached, nil
	}

	if local, err := s.readLocal(); err == nil {
		return local, nil
	}

	return []RecommendedApp{}, nil
}

func (s *RecommendedSource) decodeRecommended(raw []byte) ([]RecommendedApp, error) {
	var payload recommendedPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, fmt.Errorf("decode recommended.json: %w", err)
	}

	return payload.Apps, nil
}

func (s *RecommendedSource) writeCache(raw []byte) error {
	if s.cachePath == "" {
		return nil
	}

	cacheDir := filepath.Dir(s.cachePath)
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return fmt.Errorf("create cache dir %q: %w", cacheDir, err)
	}

	if err := os.WriteFile(s.cachePath, raw, 0o644); err != nil {
		return fmt.Errorf("write recommended cache %q: %w", s.cachePath, err)
	}

	return nil
}

func (s *RecommendedSource) readCache() ([]RecommendedApp, error) {
	if s.cachePath == "" {
		return nil, errors.New("cache path is empty")
	}

	raw, err := os.ReadFile(s.cachePath)
	if err != nil {
		return nil, fmt.Errorf("read recommended cache %q: %w", s.cachePath, err)
	}

	apps, err := s.decodeRecommended(raw)
	if err != nil {
		return nil, fmt.Errorf("decode cached recommended apps: %w", err)
	}

	return apps, nil
}

func (s *RecommendedSource) readLocal() ([]RecommendedApp, error) {
	if s.localPath == "" {
		return nil, errors.New("local path is empty")
	}

	raw, err := os.ReadFile(s.localPath)
	if err != nil {
		return nil, fmt.Errorf("read local recommended apps %q: %w", s.localPath, err)
	}

	apps, err := s.decodeRecommended(raw)
	if err != nil {
		return nil, fmt.Errorf("decode local recommended apps %q: %w", s.localPath, err)
	}

	_ = s.writeCache(raw)
	return apps, nil
}
