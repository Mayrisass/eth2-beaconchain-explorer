package handlers

import (
	"net/http"

	"github.com/gobitfly/eth2-beaconchain-explorer/templates"
)

// BuildWithAI renders the page that documents the machine readable API
// resources (/llms.txt, /llms-full.txt, /openapi/bundled.yaml) and the MCP
// server that exposes the API to AI agents.
func BuildWithAI(w http.ResponseWriter, r *http.Request) {
	templateFiles := append(layoutTemplateFiles, "build_with_ai.html")
	var buildWithAITemplate = templates.GetTemplate(templateFiles...)

	w.Header().Set("Content-Type", "text/html")

	data := InitPageData(w, r, "api_docs", "/build-with-ai", "Build with AI", templateFiles)

	if handleTemplateError(w, r, "build_with_ai.go", "BuildWithAI", "", buildWithAITemplate.ExecuteTemplate(w, "layout", data)) != nil {
		return // an error has occurred and was processed
	}
}
