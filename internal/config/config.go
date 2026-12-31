package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

const (
	DefaultCheckIntervalHours = 6
	DefaultDataDir            = "/var/apps/fnos-apps-store/var"
	DefaultMirror             = "gh-proxy"
	DefaultDockerMirror       = "daocloud"
)

type GitHubMirror struct {
	Key         string
	Label       string
	URL         string
	Description string
}

type DockerMirror struct {
	Key           string
	Label         string
	URL           string
	Description   string
	MultiRegistry bool // supports proxying multiple registries via path prefix (docker.io, ghcr.io, ...)
	// RegistryRewrites maps an upstream registry host to this mirror's
	// replacement base for that registry (e.g. "ghcr.io" -> "ghcr.nju.edu.cn/").
	// Unlike URL prefixing the registry host is REPLACED, not carried in the
	// path — the shape ghcr-only mirrors use. Empty for prefix-style mirrors.
	RegistryRewrites map[string]string
}

var gitHubMirrors = []GitHubMirror{
	{Key: "gh-proxy", Label: "GH-Proxy", URL: "https://gh-proxy.com/", Description: "公共 GitHub 文件代理，长期稳定运营"},
	{Key: "ghfast", Label: "GHFast", URL: "https://ghfast.top/", Description: "高速 GitHub 文件加速"},
	{Key: "ghproxy-net", Label: "GHProxy.net", URL: "https://ghproxy.net/", Description: "社区维护的 GitHub 加速代理"},
	{Key: "cdn-ghproxy", Label: "CDN GHProxy", URL: "https://cdn.gh-proxy.org/", Description: "CDN 节点 GitHub 加速"},
	{Key: "cors-isteed", Label: "Cors Proxy", URL: "https://cors.isteed.cc/", Description: "Cloudflare Workers GitHub 代理"},
	{Key: "gh-ddlc", Label: "GH DDLC", URL: "https://gh.ddlc.top/", Description: "GitHub 文件下载加速"},
	{Key: "custom", Label: "自定义", URL: "", Description: "使用自定义加速地址"},
	{Key: "direct", Label: "直连 GitHub", URL: "", Description: "直接从 GitHub 下载，适合有代理的用户"},
}

var dockerMirrors = []DockerMirror{
	{Key: "daocloud", Label: "DaoCloud", URL: "m.daocloud.io/", Description: "DaoCloud 公共 Docker 镜像加速", MultiRegistry: true},
	// Mirrors proxy ghcr.io on a separate host (ghcr.io/owner/img ->
	// ghcr.nju.edu.cn/owner/img), never through their docker.io host: that is
	// how ghcr apps used to dead-end (conversun/fnos-apps#286). NJU serves
	// ONLY ghcr.io.
	{Key: "nju-ghcr", Label: "NJU ghcr", Description: "南京大学 ghcr.io 专用镜像（ghcr 应用推荐）", RegistryRewrites: map[string]string{"ghcr.io": "ghcr.nju.edu.cn/"}},
	{Key: "docker-1ms", Label: "1ms.run", URL: "docker.1ms.run/", Description: "社区 Docker 镜像加速", RegistryRewrites: map[string]string{"ghcr.io": "ghcr.1ms.run/"}},
	{Key: "daocloud-docker", Label: "DaoCloud Docker", URL: "docker.m.daocloud.io/", Description: "DaoCloud Docker 镜像加速（全球可用）"},
	{Key: "ratdev", Label: "Rat.Dev", URL: "hub.rat.dev/", Description: "Rat 社区 Docker 镜像加速"},
	{Key: "1panel", Label: "1Panel", URL: "docker.1panel.live/", Description: "1Panel 官方 Docker 镜像加速（仅限国内）"},
	{Key: "dockerproxy", Label: "DockerProxy", URL: "dockerproxy.net/", Description: "Docker Proxy 社区镜像加速（仅限国内）", RegistryRewrites: map[string]string{"ghcr.io": "ghcr.dockerproxy.net/"}},
	{Key: "registry-cyou", Label: "Registry.cyou", URL: "registry.cyou/", Description: "Cloudflare Docker 镜像代理（仅限国内）"},
	{Key: "custom", Label: "自定义", URL: "", Description: "使用自定义加速地址"},
	{Key: "direct", Label: "直连 Docker Hub", URL: "", Description: "直接拉取，适合有代理的用户"},
}

func GitHubMirrorOptions() []GitHubMirror { return gitHubMirrors }
func DockerMirrorOptions() []DockerMirror { return dockerMirrors }

func GitHubMirrorPrefix(key string, cfg Config) string {
	if key == "custom" && cfg.CustomGitHubMirror != "" {
		return normalizeGitHubMirror(cfg.CustomGitHubMirror)
	}
	for _, m := range gitHubMirrors {
		if m.Key == key {
			return m.URL
		}
	}
	return gitHubMirrors[0].URL
}

func GitHubFallbackPrefixes(selectedKey string, cfg Config) []string {
	prefixes := make([]string, 0, len(gitHubMirrors))
	selected := GitHubMirrorPrefix(selectedKey, cfg)
	prefixes = append(prefixes, selected)
	for _, m := range gitHubMirrors {
		if m.Key != selectedKey && m.Key != "direct" && m.Key != "custom" && m.URL != "" && m.URL != selected {
			prefixes = append(prefixes, m.URL)
		}
	}
	if selected != "" {
		prefixes = append(prefixes, "")
	}
	return prefixes
}

// GitHubDownloadURLs returns every URL that can serve a github.com file: the
// selected mirror first, then the other mirrors, then GitHub itself.
func GitHubDownloadURLs(cfg Config, url string) []string {
	prefixes := GitHubFallbackPrefixes(cfg.Mirror, cfg)
	urls := make([]string, 0, len(prefixes))
	for _, prefix := range prefixes {
		urls = append(urls, prefix+url)
	}
	return urls
}

// GitHubSourceLabel names the mirror a download URL goes through.
func GitHubSourceLabel(url string, cfg Config) string {
	direct := ""
	for _, m := range gitHubMirrors {
		prefix := m.URL
		if m.Key == "custom" {
			prefix = normalizeGitHubMirror(cfg.CustomGitHubMirror)
		}
		if m.Key == "direct" {
			direct = m.Label
		} else if prefix != "" && strings.HasPrefix(url, prefix) {
			return m.Label
		}
	}
	return direct
}

// DockerSourceLabel names the registry mirror that serves ref for canonical.
func DockerSourceLabel(ref, canonical string, cfg Config) string {
	direct := ""
	for _, m := range dockerMirrors {
		if m.Key == "custom" {
			m = CustomDockerMirror(cfg)
		}
		if m.Key == "direct" {
			direct = m.Label
		} else if ref != canonical && m.Ref(canonical) == ref {
			return m.Label
		}
	}
	return direct
}

// normalizeGitHubMirror accepts the address with or without scheme and
// trailing slash; the file URL is appended to the result.
func normalizeGitHubMirror(address string) string {
	address = strings.TrimSpace(address)
	if address == "" {
		return ""
	}
	if !strings.Contains(address, "://") {
		address = "https://" + address
	}
	return strings.TrimRight(address, "/") + "/"
}

// Ref returns the ref this mirror serves for a canonical image ref such as
// "docker.io/library/nginx:1" or "ghcr.io/owner/img:1", or "" when the mirror
// does not carry that registry.
func (m DockerMirror) Ref(canonical string) string {
	registry, path, ok := strings.Cut(canonical, "/")
	if !ok {
		return ""
	}
	if base := m.RegistryRewrites[registry]; base != "" {
		return base + path
	}
	switch {
	case m.URL == "":
		return ""
	case m.MultiRegistry:
		return m.URL + canonical
	case registry == "docker.io":
		return m.URL + path
	}
	return ""
}

// DockerPullRefs returns the selected mirror's ref for canonical and every
// other source, ending with canonical itself. selected is empty when the
// chosen mirror does not carry that registry.
func DockerPullRefs(canonical string, cfg Config) (selected string, others []string) {
	if cfg.DockerMirror == "direct" {
		selected = canonical
	}
	for _, m := range dockerMirrors {
		if m.Key == "custom" && cfg.DockerMirror == "custom" {
			m = CustomDockerMirror(cfg)
		}
		ref := m.Ref(canonical)
		switch {
		case ref == "":
		case m.Key == cfg.DockerMirror:
			selected = ref
		default:
			others = append(others, ref)
		}
	}
	if selected != canonical {
		others = append(others, canonical)
	}
	return selected, others
}

// CustomDockerMirror builds the user's own docker.io mirror. Image refs have
// no scheme, but people paste one.
func CustomDockerMirror(cfg Config) DockerMirror {
	address := strings.TrimSpace(cfg.CustomDockerMirror)
	if _, rest, ok := strings.Cut(address, "://"); ok {
		address = rest
	}
	if address = strings.TrimRight(address, "/"); address != "" {
		address += "/"
	}
	return DockerMirror{Key: "custom", Label: "自定义", URL: address}
}

// Config holds the persistent store configuration.
type Config struct {
	AccessTokenHash    string   `json:"access_token_hash,omitempty"`
	CheckIntervalHours int      `json:"check_interval_hours"`
	Mirror             string   `json:"mirror"`
	DockerMirror       string   `json:"docker_mirror"`
	CustomGitHubMirror string   `json:"custom_github_mirror,omitempty"`
	CustomDockerMirror string   `json:"custom_docker_mirror,omitempty"`
	InstallVolume      int      `json:"install_volume"`
	IgnoredApps        []string `json:"ignored_apps,omitempty"`
}

// IsAppIgnored returns true if the given app is in the ignored list.
func (c Config) IsAppIgnored(appName string) bool {
	for _, name := range c.IgnoredApps {
		if name == appName {
			return true
		}
	}
	return false
}

// Manager handles loading and saving config to disk.
type Manager struct {
	mu       sync.RWMutex
	cfg      Config
	filePath string
}

// NewManager creates a config manager for the given data directory.
// If dataDir is empty, DefaultDataDir is used.
func NewManager(dataDir string) *Manager {
	if dataDir == "" {
		dataDir = DefaultDataDir
	}
	return &Manager{
		filePath: filepath.Join(dataDir, "config.json"),
		cfg:      defaultConfig(),
	}
}

func defaultConfig() Config {
	return Config{
		CheckIntervalHours: DefaultCheckIntervalHours,
		Mirror:             DefaultMirror,
		DockerMirror:       DefaultDockerMirror,
	}
}

// LoadConfig reads the config file from disk.
// If the file does not exist, defaults are used.
func (m *Manager) LoadConfig() (Config, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	raw, err := os.ReadFile(m.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			m.cfg = defaultConfig()
			return m.cfg, nil
		}
		return m.cfg, err
	}

	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return m.cfg, err
	}

	if cfg.CheckIntervalHours < 1 {
		cfg.CheckIntervalHours = DefaultCheckIntervalHours
	}
	// Also covers mirrors that have since been retired.
	if !slices.ContainsFunc(gitHubMirrors, func(m GitHubMirror) bool { return m.Key == cfg.Mirror }) {
		cfg.Mirror = DefaultMirror
	}
	if cfg.DockerMirror == "" {
		cfg.DockerMirror = DefaultDockerMirror
	}

	m.cfg = cfg
	return m.cfg, nil
}

// SaveConfig writes the config to disk.
func (m *Manager) SaveConfig(cfg Config) error {
	if cfg.CheckIntervalHours < 1 {
		cfg.CheckIntervalHours = DefaultCheckIntervalHours
	}
	if cfg.Mirror == "" {
		cfg.Mirror = DefaultMirror
	}
	if cfg.DockerMirror == "" {
		cfg.DockerMirror = DefaultDockerMirror
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if err := os.MkdirAll(filepath.Dir(m.filePath), 0o755); err != nil {
		return err
	}

	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}

	// Commit on disk before changing live access protection. A failed save
	// must not lock the current browser out with an unpersisted token.
	f, err := os.CreateTemp(filepath.Dir(m.filePath), ".config-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(raw); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), m.filePath); err != nil {
		return err
	}
	m.cfg = cfg
	return nil
}

// Get returns the current in-memory config.
func (m *Manager) Get() Config {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.cfg
}
