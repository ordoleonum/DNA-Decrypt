# Creates a free, self-signed code-signing certificate for "CN=ordoleonum" in the current user's certificate store
# (Cert:\CurrentUser\My) and exports its public part to dist\ordoleonum-codesign.cer. Run once; build_exe.ps1 then
# signs DNA-Decrypt.exe with it automatically. The private key never leaves this Windows account.
#
# -ForCI: creates a certificate whose private key CAN be exported, and saves it, password-protected, so GitHub Actions
# can sign releases (.github/workflows/release.yml). It prints the two repository secrets to add. This is a new
# certificate with a new thumbprint; it replaces the old one for local builds too (build_exe.ps1 uses the newest).
#
# What a self-signed signature does: anyone can check that the .exe has not been altered since it was signed, and
# that it was signed by this certificate (compare the thumbprint). What it does not do: it does not make Windows
# SmartScreen trust the file. That needs a certificate from a paid certificate authority.
# Usage: powershell -ExecutionPolicy Bypass -File tools\make_signing_cert.ps1 [-ForCI]
param([switch]$ForCI)
$ErrorActionPreference = 'Stop'
$existing = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object { $_.Subject -eq 'CN=ordoleonum' -and $_.NotAfter -gt (Get-Date) }
if ($existing -and -not $ForCI) { $cert = $existing | Sort-Object NotAfter -Descending | Select-Object -First 1; Write-Host "Already exists: $($cert.Thumbprint)" }
else {
    $policy = if ($ForCI) { 'Exportable' } else { 'NonExportable' }
    $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=ordoleonum' -CertStoreLocation Cert:\CurrentUser\My `
        -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyExportPolicy $policy -NotAfter (Get-Date).AddYears(5)
    Write-Host "Created: $($cert.Thumbprint) (valid until $($cert.NotAfter.ToString('yyyy-MM-dd')))"
}
$dist = Join-Path (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)) 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
Export-Certificate -Cert $cert -FilePath (Join-Path $dist 'ordoleonum-codesign.cer') | Out-Null
Write-Host "Public certificate: $(Join-Path $dist 'ordoleonum-codesign.cer')"

if ($ForCI) {
    # A random password, then the private key exported to a file outside the project folder.
    $bytes = New-Object byte[] 24; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = [Convert]::ToBase64String($bytes)
    $folder = Join-Path ([Environment]::GetFolderPath('Desktop')) 'DNA-Decrypt-signing-secrets'
    New-Item -ItemType Directory -Force $folder | Out-Null
    $pfx = Join-Path $folder 'codesign.pfx'
    Export-PfxCertificate -Cert $cert -FilePath $pfx -Password (ConvertTo-SecureString $password -AsPlainText -Force) | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $folder 'CODESIGN_PFX_BASE64.txt'), [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($pfx)))
    [System.IO.File]::WriteAllText((Join-Path $folder 'CODESIGN_PFX_PASSWORD.txt'), $password)
    Write-Host ''
    Write-Host "Saved to $folder"
    Write-Host 'On GitHub open the repository > Settings > Secrets and variables > Actions > New repository secret, and add:'
    Write-Host '  CODESIGN_PFX_BASE64    = the contents of CODESIGN_PFX_BASE64.txt'
    Write-Host '  CODESIGN_PFX_PASSWORD  = the contents of CODESIGN_PFX_PASSWORD.txt'
    Write-Host 'Then keep codesign.pfx somewhere safe (it is the private key) and delete the two .txt files.'
}
