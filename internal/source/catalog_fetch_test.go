package source

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"fnos-store/internal/config"
)

func TestFetchAppsFallsBackToCacheWhenBudgetExpires(t *testing.T) {
	const iconURL = "https://raw.githubusercontent.com/conversun/fnos-apps/main/icon.png"
	cachePath := writeCatalogTestCache(t, `{"apps":[{"appname":"cached","icon_url":"`+iconURL+`"}]}`)
	src := NewFNOSAppsSource(cachePath, "", nil)
	fetcher, attempts := stalledCatalogFetcher(t)
	src.fetcher = fetcher

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var statuses []string
	apps, err := src.FetchAppsWithProgress(ctx, func(p FetchProgress) {
		statuses = append(statuses, p.Status)
	})
	if err != nil {
		t.Fatal(err)
	}
	wantIcon := config.GitHubMirrorPrefix(config.DefaultMirror, config.Config{}) + iconURL
	if len(apps) != 1 || apps[0].AppName != "cached" || apps[0].IconURL != wantIcon {
		t.Fatalf("got %#v, want cached app with icon %q", apps, wantIcon)
	}
	if attempts.Load() != 1 || ctx.Err() != nil {
		t.Fatalf("got %d attempts and caller context error %v, want the budget to stop after one attempt", attempts.Load(), ctx.Err())
	}
	if want := []string{"trying", "failed"}; !slices.Equal(statuses, want) {
		t.Fatalf("got progress statuses %v, want %v", statuses, want)
	}
}

func TestFetchRecommendedAppsFallsBackToCacheWhenBudgetExpires(t *testing.T) {
	cachePath := writeCatalogTestCache(t, `{"apps":[{"name":"cached"}]}`)
	src := NewRecommendedSource(cachePath, "", nil)
	fetcher, attempts := stalledCatalogFetcher(t)
	src.fetcher = fetcher

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	apps, err := src.FetchRecommendedApps(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(apps) != 1 || apps[0].Name != "cached" {
		t.Fatalf("got %#v, want cached recommendation", apps)
	}
	if attempts.Load() != 1 || ctx.Err() != nil {
		t.Fatalf("got %d attempts and caller context error %v, want the budget to stop after one attempt", attempts.Load(), ctx.Err())
	}
}

func TestFetchAppsUsesSuccessfulMirrorForIcons(t *testing.T) {
	const iconURL = "https://raw.githubusercontent.com/conversun/fnos-apps/main/icon.png"
	cfg := config.Config{Mirror: config.DefaultMirror}
	prefixes := config.GitHubFallbackPrefixes(cfg.Mirror, cfg)
	firstMirror, err := url.Parse(prefixes[0])
	if err != nil {
		t.Fatal(err)
	}
	src := NewFNOSAppsSource("", "", nil)
	src.fetcher.client = catalogTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Host == firstMirror.Host {
			<-r.Context().Done()
			return
		}
		_, _ = io.WriteString(w, `{"apps":[{"appname":"app","icon_url":"`+iconURL+`"},{"appname":"no-icon"}]}`)
	})
	src.fetcher.attemptTimeout = 250 * time.Millisecond
	src.fetcher.budget = 3 * time.Second

	var progress []FetchProgress
	apps, err := src.FetchAppsWithProgress(t.Context(), func(p FetchProgress) {
		progress = append(progress, p)
	})
	if err != nil {
		t.Fatal(err)
	}
	wantIcon := prefixes[1] + iconURL
	if len(apps) != 2 || apps[0].IconURL != wantIcon || apps[1].IconURL != "" {
		t.Fatalf("got %#v, want one icon with prefix %q and one missing icon", apps, prefixes[1])
	}
	if len(progress) != 4 ||
		progress[0].Status != "trying" || progress[1].Status != "failed" ||
		progress[2].Status != "trying" || progress[3].Status != "success" ||
		progress[1].URL != prefixes[0] || progress[3].URL != prefixes[1] {
		t.Fatalf("unexpected mirror progress: %#v", progress)
	}
}

func TestFetchAppsSkipsCatalogOlderThanCache(t *testing.T) {
	const stale = `{"generated_at":"2026-12-14T00:00:00Z","apps":[
		{"appname":"homeassistant","release_tag":"homeassistant/v2026.12.2","file_prefix":"homeassistant","fpk_version":"2026.12.2","platforms":["x86","arm"]}
	]}`
	const cached = `{"generated_at":"2026-12-15T00:00:00Z","apps":[
		{"appname":"homeassistant","release_tag":"homeassistant/v2026.12.2-r1","file_prefix":"homeassistant","fpk_version":"2026.12.2-r1","platforms":["x86","arm"]}
	]}`
	const fresh = `{"generated_at":"2026-12-30T00:00:00Z","apps":[
		{"appname":"homeassistant","release_tag":"homeassistant/v2026.12.4","file_prefix":"homeassistant","fpk_version":"2026.12.4","platforms":["x86","arm"]}
	]}`
	cfg := config.Config{Mirror: config.DefaultMirror}
	prefixes := config.GitHubFallbackPrefixes(cfg.Mirror, cfg)
	firstMirror, err := url.Parse(prefixes[0])
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, nextResponse, wantCache, wantVersion string
	}{
		{"fresh fallback", fresh, fresh, "2026.12.4"},
		{"every mirror stale", stale, cached, "2026.12.2-r1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cachePath := writeCatalogTestCache(t, cached)
			src := NewFNOSAppsSource(cachePath, "", nil)
			src.platform = "arm"
			src.fetcher.client = catalogTestClient(t, func(w http.ResponseWriter, r *http.Request) {
				if got := r.Header.Get("Cache-Control"); got != "no-cache" {
					t.Errorf("request Cache-Control = %q, want no-cache", got)
				}
				if r.Host == firstMirror.Host {
					_, _ = io.WriteString(w, stale)
					return
				}
				_, _ = io.WriteString(w, tc.nextResponse)
			})

			var progress []FetchProgress
			apps, err := src.FetchAppsWithProgress(t.Context(), func(p FetchProgress) {
				progress = append(progress, p)
			})
			if err != nil {
				t.Fatal(err)
			}
			wantAsset := githubReleaseBase + "/homeassistant/v" + tc.wantVersion + "/homeassistant_" + tc.wantVersion + "_arm.fpk"
			if len(apps) != 1 || apps[0].FpkVersion != tc.wantVersion || apps[0].FpkURL != wantAsset {
				t.Fatalf("got %#v, want %q", apps, wantAsset)
			}
			if len(progress) < 4 || progress[1].Status != "failed" || progress[1].URL != prefixes[0] {
				t.Errorf("first mirror was not rejected: %#v", progress)
			}
			raw, err := os.ReadFile(cachePath)
			if err != nil {
				t.Fatal(err)
			}
			if string(raw) != tc.wantCache {
				t.Errorf("wrong cached catalog: %s", raw)
			}
		})
	}
}

func TestDecodeAppsFiltersDeclaredArchitectures(t *testing.T) {
	src := NewFNOSAppsSource("", "", nil)
	raw := []byte(`{"apps":[
		{"appname":"melody-hub","release_tag":"melody-hub/v1.0.0-r6","file_prefix":"melody-hub","fpk_version":"1.0.0-r6","platforms":["x86"]},
		{"appname":"legacy","release_tag":"legacy/v1","file_prefix":"legacy","fpk_version":"1"},
		{"appname":"unavailable","platforms":[]}
	]}`)
	src.platform = "arm"
	catalog, err := src.decodeApps(raw, "")
	if err != nil {
		t.Fatal(err)
	}
	wantARM := githubReleaseBase + "/legacy/v1/legacy_1_arm.fpk"
	if len(catalog.apps) != 1 || catalog.apps[0].AppName != "legacy" || catalog.apps[0].FpkURL != wantARM {
		t.Fatalf("ARM catalog = %#v, want only %q", catalog.apps, wantARM)
	}
	src.platform = "x86"
	catalog, err = src.decodeApps(raw, "")
	if err != nil {
		t.Fatal(err)
	}
	wantX86 := githubReleaseBase + "/melody-hub/v1.0.0-r6/melody-hub_1.0.0-r6_x86.fpk"
	if len(catalog.apps) != 2 || catalog.apps[0].AppName != "melody-hub" || catalog.apps[0].FpkURL != wantX86 {
		t.Fatalf("x86 catalog = %#v, want %q and legacy", catalog.apps, wantX86)
	}
}

func TestDecodeAppsIncompleteDownloadMetadata(t *testing.T) {
	src := NewFNOSAppsSource("", "", nil)
	catalog, err := src.decodeApps([]byte(`{"apps":[
		{"appname":"no-tag","file_prefix":"tool","fpk_version":"1"},
		{"appname":"no-prefix","release_tag":"tool/v1","fpk_version":"1"},
		{"appname":"no-version","release_tag":"tool/v1","file_prefix":"tool"}
	]}`), "")
	if err != nil || len(catalog.apps) != 3 {
		t.Fatalf("expected three metadata entries, got %+v, err=%v", catalog, err)
	}
	for _, app := range catalog.apps {
		if app.FpkURL != "" {
			t.Errorf("%s advertised invalid package %q", app.AppName, app.FpkURL)
		}
	}
}

func TestDecodeAppsServicePortSpecs(t *testing.T) {
	src := NewFNOSAppsSource("", "", nil)
	catalog, err := src.decodeApps([]byte(`{"apps":[
		{"appname":"legacy","service_port":8080},
		{"appname":"mixed","service_port":8000,"service_port_spec":"${wizard_http_port}, 8443"}
	]}`), "")
	if err != nil {
		t.Fatal(err)
	}
	apps := catalog.apps
	if len(apps) != 2 {
		t.Fatalf("got %d apps, want 2", len(apps))
	}
	if app := apps[0]; app.ServicePort != 8080 || app.ServicePortSpec != "" {
		t.Errorf("legacy entry: service port = %d, spec = %q", app.ServicePort, app.ServicePortSpec)
	}
	if app := apps[1]; app.ServicePort != 8000 || app.ServicePortSpec != "${wizard_http_port}, 8443" {
		t.Errorf("mixed entry: service port = %d, spec = %q", app.ServicePort, app.ServicePortSpec)
	}
}

func writeCatalogTestCache(t *testing.T, payload string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "catalog.json")
	if err := os.WriteFile(path, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func stalledCatalogFetcher(t *testing.T) (catalogFetcher, *atomic.Int32) {
	t.Helper()
	var attempts atomic.Int32
	return catalogFetcher{
		client: catalogTestClient(t, func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}),
		attemptTimeout: time.Second,
		budget:         400 * time.Millisecond,
	}, &attempts
}

func catalogTestClient(t *testing.T, handler http.HandlerFunc) *http.Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	endpoint, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{Transport: testCatalogTransport{
		endpoint:  endpoint,
		transport: server.Client().Transport,
	}}
}

// Route every mirror through the test server while preserving its original host.
type testCatalogTransport struct {
	endpoint  *url.URL
	transport http.RoundTripper
}

func (tr testCatalogTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	local := req.Clone(req.Context())
	local.Host = req.URL.Host
	local.URL.Scheme = tr.endpoint.Scheme
	local.URL.Host = tr.endpoint.Host
	return tr.transport.RoundTrip(local)
}
