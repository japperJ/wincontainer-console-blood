$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$env:PORT = if ($env:PORT) { $env:PORT } else { "8096" }
$env:WINCONTAINER_CONSOLE_WEB = Join-Path $root "web"
$env:WINCONTAINER_MCP_URL = if ($env:WINCONTAINER_MCP_URL) { $env:WINCONTAINER_MCP_URL } else { "http://127.0.0.1:5123/mcp" }
& (Join-Path $root "console.exe")
