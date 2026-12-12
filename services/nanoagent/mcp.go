package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
)

type mcpEnvelope struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

// Each transport exposes exactly one tool. The local preview tool is never
// advertised by the browser's HTTP endpoint.
type singleToolMCP struct {
	name, instructions string
	tool               map[string]any
}

type mcpCall func(json.RawMessage) (map[string]any, error)

func (server singleToolMCP) run(input io.Reader, output io.Writer, maxBytes int, call mcpCall) error {
	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 4096), maxBytes)
	encoder := json.NewEncoder(output)
	for scanner.Scan() {
		var request mcpEnvelope
		if err := json.Unmarshal(scanner.Bytes(), &request); err != nil {
			return err
		}
		if len(request.ID) == 0 {
			continue
		}
		if err := encoder.Encode(server.response(request, call)); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func (server singleToolMCP) response(request mcpEnvelope, call mcpCall) map[string]any {
	var result any
	var failure error
	switch request.Method {
	case "initialize":
		result = map[string]any{
			"protocolVersion": "2025-11-25",
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": server.name, "version": "1.0.0"},
			"instructions":    server.instructions,
		}
	case "ping":
		result = map[string]any{}
	case "tools/list":
		result = map[string]any{"tools": []any{server.tool}}
	case "tools/call":
		var parameters struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(request.Params, &parameters); err != nil || parameters.Name != server.tool["name"] {
			failure = errors.New("unknown MCP tool")
			break
		}
		result, failure = call(parameters.Arguments)
	default:
		failure = errors.New("unsupported MCP method")
	}
	response := map[string]any{"jsonrpc": "2.0", "id": request.ID}
	if failure != nil {
		response["error"] = map[string]any{"code": -32602, "message": failure.Error()}
	} else {
		response["result"] = result
	}
	return response
}
