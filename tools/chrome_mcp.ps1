param(
  [string]$ChromePath = "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  [int]$Port = 9222,
  [string]$UserDataDir = (Join-Path $env:TEMP "chrome-mcp-debug")
)

& $ChromePath `
  --remote-debugging-port=$Port `
  --user-data-dir="$UserDataDir"
