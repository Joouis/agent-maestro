$ErrorActionPreference = 'Stop'
$root = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP 'AM clients')

# Use the Windows packages directly, without running installers or npm lifecycle scripts.
function Install-SmokeClient($name, $archive, $integrity) {
    $dir = New-Item -ItemType Directory -Path (Join-Path $root $name)
    $file = Join-Path $dir 'client.tgz'
    Invoke-WebRequest "https://registry.npmjs.org/$archive" -OutFile $file
    $expected = [Convert]::ToHexString([Convert]::FromBase64String($integrity))
    if ((Get-FileHash $file -Algorithm SHA512).Hash -ne $expected) { throw "$name checksum mismatch" }
    tar.exe -xzf $file -C $dir
    if ($LASTEXITCODE) { throw "$name extraction failed" }
    $exe = Get-ChildItem $dir -Recurse -File -Filter "$name.exe" | Select-Object -First 1
    if (!$exe) { throw "Missing $name.exe" }
    $exe.DirectoryName >> $env:GITHUB_PATH
}

Install-SmokeClient codex '@openai/codex/-/codex-0.172.0-win32-x64.tgz' '48pULjlTwpBZ/TfbOnpnmloHaTQAYELbaiKHEX7qmrtLFIcnPigaNN3omyetPdAuvrRXrmNFRlKfvQme19ZmRA=='
Install-SmokeClient claude '@anthropic-ai/claude-code-win32-x64/-/claude-code-win32-x64-2.1.322.tgz' 'MCf137rbW8N6PjmF04HHmKfc+yKHu8w3Uq0yqkIj5snr3KHAL4et+H5bMe05DgFmjdnRoXIVcaXg4QXgHNUw4A=='
Install-SmokeClient copilot '@github/copilot-win32-x64/-/copilot-win32-x64-1.0.126-2.tgz' 'NS20K1wQyeclvF1irV2wQOa79EPYnmabJPUpfd5NUfj8NPVGRJdXqQBUuw/Nb66Dno7AJpmDA8GdVlDP8i5t5w=='

# URL and SHA-512 from Google's windows_amd64 manifest for Antigravity 1.6.1.
$agy = Join-Path $root 'agy.exe'
Invoke-WebRequest 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/windows-x64/cli_windows_x64.exe' -OutFile $agy
if ((Get-FileHash $agy -Algorithm SHA512).Hash -ne '1bc7d46da13a31c3520b108b31409274403a8dcb54266cd72e83e7415d5803d2542364e1880f0ddb51aa8de537a6e989bc4f0265a854c127e3ef2d5cfa31c410') {
    throw 'Antigravity checksum mismatch'
}
$root.FullName >> $env:GITHUB_PATH
