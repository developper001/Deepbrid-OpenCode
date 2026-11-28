Start-Process pwsh `
  -ArgumentList @(
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'opencode service restart'
  ) `
  -WindowStyle Hidden
