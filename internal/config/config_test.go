package config

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// Each mirror gets the ref shape it actually serves. A docker.io-only mirror
// must never be asked for ghcr.io images (conversun/fnos-apps#286, #267).
func TestDockerPullRefs(t *testing.T) {
	const hub, ghcr, other = "docker.io/library/nginx:1", "ghcr.io/o/img:1", "docker.cnb.cool/o/img:1"
	cases := []struct {
		name, key, custom, image, selected string
		contains                           []string
	}{
		{"multi-registry mirror", "daocloud", "", hub, "m.daocloud.io/docker.io/library/nginx:1", []string{"docker.1ms.run/library/nginx:1", hub}},
		{"docker.io-only shape", "docker-1ms", "", hub, "docker.1ms.run/library/nginx:1", []string{"m.daocloud.io/docker.io/library/nginx:1", hub}},
		{"ghcr host rewrite", "docker-1ms", "", ghcr, "ghcr.1ms.run/o/img:1", []string{"ghcr.nju.edu.cn/o/img:1", ghcr}},
		{"NJU has no docker.io", "nju-ghcr", "", hub, "", []string{"docker.1ms.run/library/nginx:1", hub}},
		{"docker.io-only mirror has no ghcr", "ratdev", "", ghcr, "", []string{"ghcr.nju.edu.cn/o/img:1", ghcr}},
		{"custom address is normalized", "custom", "https://mirror.example.com", hub, "mirror.example.com/library/nginx:1", []string{hub}},
		{"direct keeps mirrors as fallback", "direct", "", hub, hub, []string{"m.daocloud.io/docker.io/library/nginx:1"}},
		{"unknown registry", "docker-1ms", "", other, "", []string{other}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			selected, others := DockerPullRefs(tc.image, Config{DockerMirror: tc.key, CustomDockerMirror: tc.custom})
			if selected != tc.selected {
				t.Errorf("selected = %q, want %q", selected, tc.selected)
			}
			for _, want := range tc.contains {
				if !slices.Contains(others, want) {
					t.Errorf("others %v lack %q", others, want)
				}
			}
			all := append([]string{selected}, others...)
			slices.Sort(all)
			if len(slices.Compact(slices.Clone(all))) != len(all) {
				t.Errorf("duplicates in %v", all)
			}
			if tc.image == ghcr && slices.Contains(all, "hub.rat.dev/o/img:1") {
				t.Errorf("ghcr image offered to a docker.io-only mirror: %v", all)
			}
		})
	}
}

func TestGitHubDownloadURLs(t *testing.T) {
	const theirs = "https://github.com/someone/app/releases/download/a/a.fpk"
	if got := GitHubDownloadURLs(Config{Mirror: "ghfast"}, theirs); got[0] != "https://ghfast.top/"+theirs || got[len(got)-1] != theirs {
		t.Errorf("selected first, upstream last: %v", got)
	}
	if got := GitHubDownloadURLs(Config{Mirror: "direct"}, theirs); got[0] != theirs {
		t.Errorf("direct: %v", got)
	}
	if got := GitHubDownloadURLs(Config{Mirror: "custom", CustomGitHubMirror: "proxy.example.com"}, theirs); got[0] != "https://proxy.example.com/"+theirs {
		t.Errorf("custom: %v", got)
	}
}

func TestRetiredMirrorFallsBackToDefault(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"mirror":"conversun","docker_mirror":"nju-ghcr"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := NewManager(dir).LoadConfig()
	if err != nil || cfg.Mirror != DefaultMirror || cfg.DockerMirror != "nju-ghcr" {
		t.Fatalf("got %+v, %v", cfg, err)
	}
}
