param([string]$File)
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$null = [System.Management.Automation.Language.Parser]::ParseFile($File, [ref]$tokens, [ref]$errors)
if ($errors -and $errors.Count -gt 0) {
  Write-Output "PARSE_ERRORS=$($errors.Count)"
  $errors | Select-Object -First 5 | ForEach-Object {
    Write-Output ("  line {0}: {1}" -f $_.Extent.StartLineNumber, $_.Message)
  }
  exit 1
}
Write-Output "PARSE_OK tokens=$($tokens.Count)"
exit 0