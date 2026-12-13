package api

import (
	"encoding/json"
	"net/http"
	"time"

	"fnos-store/internal/config"
)

type mirrorOptionResponse struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Description string `json:"description"`
}

type volumeOptionResponse struct {
	Index      int    `json:"index"`
	Path       string `json:"path"`
	TotalBytes uint64 `json:"total_bytes"`
	FreeBytes  uint64 `json:"free_bytes"`
}

type settingsResponse struct {
	AccessProtection    bool                   `json:"access_protection"`
	CheckIntervalHours  int                    `json:"check_interval_hours"`
	Mirror              string                 `json:"mirror"`
	MirrorOptions       []mirrorOptionResponse `json:"mirror_options"`
	DockerMirror        string                 `json:"docker_mirror"`
	DockerMirrorOptions []mirrorOptionResponse `json:"docker_mirror_options"`
	CustomGitHubMirror  string                 `json:"custom_github_mirror,omitempty"`
	CustomDockerMirror  string                 `json:"custom_docker_mirror,omitempty"`
	InstallVolume       int                    `json:"install_volume"`
	VolumeOptions       []volumeOptionResponse `json:"volume_options"`
	TrustUnsigned       bool                   `json:"trust_unsigned"`
}

type settingsRequest struct {
	AccessToken        *string `json:"access_token"`
	CheckIntervalHours int     `json:"check_interval_hours"`
	Mirror             string  `json:"mirror"`
	DockerMirror       string  `json:"docker_mirror"`
	CustomGitHubMirror string  `json:"custom_github_mirror"`
	CustomDockerMirror string  `json:"custom_docker_mirror"`
	InstallVolume      int     `json:"install_volume"`
	TrustUnsigned      bool    `json:"trust_unsigned"`
}

func githubMirrorOptionsResponse() []mirrorOptionResponse {
	mirrors := config.GitHubMirrorOptions()
	opts := make([]mirrorOptionResponse, len(mirrors))
	for i, m := range mirrors {
		opts[i] = mirrorOptionResponse{Key: m.Key, Label: m.Label, Description: m.Description}
	}
	return opts
}

func dockerMirrorOptionsResponse() []mirrorOptionResponse {
	mirrors := config.DockerMirrorOptions()
	opts := make([]mirrorOptionResponse, len(mirrors))
	for i, m := range mirrors {
		opts[i] = mirrorOptionResponse{Key: m.Key, Label: m.Label, Description: m.Description}
	}
	return opts
}

func (s *Server) handleGetSettings(w http.ResponseWriter, _ *http.Request) {
	if s.configMgr == nil {
		writeAPIError(w, http.StatusInternalServerError, "config not available")
		return
	}

	cfg := s.configMgr.Get()

	var volOpts []volumeOptionResponse
	if volumes, err := s.ac.ListVolumes(); err == nil {
		volOpts = make([]volumeOptionResponse, len(volumes))
		for i, v := range volumes {
			volOpts[i] = volumeOptionResponse{Index: v.Index, Path: v.Path, TotalBytes: v.TotalBytes, FreeBytes: v.FreeBytes}
		}
	}

	writeJSON(w, http.StatusOK, settingsResponse{
		AccessProtection:    cfg.AccessTokenHash != "",
		CheckIntervalHours:  cfg.CheckIntervalHours,
		Mirror:              cfg.Mirror,
		MirrorOptions:       githubMirrorOptionsResponse(),
		DockerMirror:        cfg.DockerMirror,
		DockerMirrorOptions: dockerMirrorOptionsResponse(),
		CustomGitHubMirror:  cfg.CustomGitHubMirror,
		CustomDockerMirror:  cfg.CustomDockerMirror,
		InstallVolume:       cfg.InstallVolume,
		VolumeOptions:       volOpts,
		TrustUnsigned:       cfg.TrustUnsigned,
	})
}

func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	if s.configMgr == nil {
		writeAPIError(w, http.StatusInternalServerError, "config not available")
		return
	}

	var req settingsRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, "invalid json")
		return
	}

	if req.CheckIntervalHours < 1 {
		req.CheckIntervalHours = config.DefaultCheckIntervalHours
	}

	if req.Mirror == "" {
		req.Mirror = config.DefaultMirror
	}
	if req.DockerMirror == "" {
		req.DockerMirror = config.DefaultDockerMirror
	}

	existing := s.configMgr.Get()
	tokenHash := existing.AccessTokenHash
	if req.AccessToken != nil {
		if len(*req.AccessToken) > 0 && (len(*req.AccessToken) < 16 || len(*req.AccessToken) > 256) {
			writeAPIError(w, http.StatusBadRequest, "访问令牌长度须为 16–256 字节")
			return
		}
		tokenHash = ""
		if *req.AccessToken != "" {
			tokenHash = accessTokenHash(*req.AccessToken)
		}
	}
	cfg := config.Config{
		AccessTokenHash:    tokenHash,
		CheckIntervalHours: req.CheckIntervalHours,
		Mirror:             req.Mirror,
		DockerMirror:       req.DockerMirror,
		CustomGitHubMirror: req.CustomGitHubMirror,
		CustomDockerMirror: req.CustomDockerMirror,
		InstallVolume:      req.InstallVolume,
		IgnoredApps:        existing.IgnoredApps,
		TrustUnsigned:      req.TrustUnsigned,
	}

	if err := s.configMgr.SaveConfig(cfg); err != nil {
		writeAPIError(w, http.StatusInternalServerError, err.Error())
		return
	}

	if s.scheduler != nil {
		s.scheduler.SetInterval(time.Duration(req.CheckIntervalHours) * time.Hour)
	}

	var volOpts []volumeOptionResponse
	if volumes, err := s.ac.ListVolumes(); err == nil {
		volOpts = make([]volumeOptionResponse, len(volumes))
		for i, v := range volumes {
			volOpts[i] = volumeOptionResponse{Index: v.Index, Path: v.Path, TotalBytes: v.TotalBytes, FreeBytes: v.FreeBytes}
		}
	}

	writeJSON(w, http.StatusOK, settingsResponse{
		AccessProtection:    cfg.AccessTokenHash != "",
		CheckIntervalHours:  req.CheckIntervalHours,
		Mirror:              req.Mirror,
		MirrorOptions:       githubMirrorOptionsResponse(),
		DockerMirror:        req.DockerMirror,
		DockerMirrorOptions: dockerMirrorOptionsResponse(),
		CustomGitHubMirror:  req.CustomGitHubMirror,
		CustomDockerMirror:  req.CustomDockerMirror,
		InstallVolume:       req.InstallVolume,
		VolumeOptions:       volOpts,
		TrustUnsigned:       req.TrustUnsigned,
	})
}
