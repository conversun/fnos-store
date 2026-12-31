package source

import (
	"strings"
	"testing"
)

func TestMergeRecommended(t *testing.T) {
	sha := strings.Repeat("a", 64)
	file := RecommendedFile{URL: "https://github.com/o/r/releases/download/v1/a.fpk", SHA256: sha, Size: 9}
	pkg := func(name string, files map[string]RecommendedFile) *RecommendedPackage {
		return &RecommendedPackage{AppName: name, Version: "1", FpkVersion: "1-2", AppType: "docker", ServicePort: 80, Files: files}
	}
	got := MergeRecommended([]RemoteApp{{AppName: "main"}, {AppName: "packaged-here"}}, []RecommendedApp{
		{Name: "slug", Category: "ai", SourceURL: "https://github.com/o/r/releases", Package: pkg("Real.Name", map[string]RecommendedFile{"x86": file, "arm": file})},
		{Name: "arm-only", Package: pkg("arm-app", map[string]RecommendedFile{"arm": file})},
		{Name: "collection", LatestVersion: "7"},
		{Name: "dup", Package: pkg("main", map[string]RecommendedFile{"x86": file})},
		{Name: "packaged-here"},
		{Name: "traversal", Package: pkg("../evil", map[string]RecommendedFile{"x86": file})},
		{Name: "elsewhere", Package: pkg("e", map[string]RecommendedFile{"x86": {URL: "https://example.com/a.fpk", SHA256: sha}})},
		{Name: "no-digest", Package: pkg("n", map[string]RecommendedFile{"x86": {URL: file.URL}})},
	}, "x86")

	byName := map[string]RemoteApp{}
	for _, app := range got {
		byName[app.AppName] = app
	}
	if len(got) != 7 || len(byName) != 7 {
		t.Fatalf("got %d apps: %+v", len(got), got)
	}
	app := byName["Real.Name"]
	if app.FpkURL != file.URL || app.SHA256 != sha || app.FpkVersion != "1-2" || app.Category != "ai" || !app.ThirdParty || app.LinkOnly {
		t.Errorf("installable app: %+v", app)
	}
	for _, name := range []string{"collection", "traversal", "elsewhere", "no-digest"} {
		if app, ok := byName[name]; !ok || !app.LinkOnly || app.FpkURL != "" {
			t.Errorf("%s must only link to its source: %+v", name, app)
		}
	}
	if _, ok := byName["arm-app"]; ok {
		t.Error("an ARM-only package was offered on x86")
	}
	if byName["main"].ThirdParty {
		t.Error("the main catalog must win over a third-party entry")
	}
}
