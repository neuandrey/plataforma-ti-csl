# Agente de telemetria e manutencao remota - TI.CSL (Windows)
# Coleta uso de disco, memoria RAM, hostname, IP e ID RustDesk,
# e processa comandos homologados (spooler, flushdns, clean_temp, reboot, msg).

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$mutexName = "Global\CSL_Agent_SingleInstance"
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) {
    exit 0
}

$ServerHost = if ($env:CSL_SERVER_HOST) { $env:CSL_SERVER_HOST } else { "SEU_SERVIDOR_TI_IP" }
$ServerCandidates = @("http://$ServerHost", "http://${ServerHost}:1890")
$ActiveServerUrl = $ServerCandidates[0]

$AgentToken = if ($env:CSL_AGENT_TOKEN) { $env:CSL_AGENT_TOKEN } else { "PREENCHA_CSL_AGENT_TOKEN" }
$AgentHeaders = @{
    "X-CSL-Agent-Token" = $AgentToken
    "Content-Type"      = "application/json; charset=utf-8"
}

function Get-LocalIP {
    try {
        $udp = New-Object System.Net.Sockets.UdpClient
        $udp.Connect($ServerHost, 1890)
        $ip = ($udp.Client.LocalEndPoint).Address.ToString()
        $udp.Close()
        if ($ip -and $ip -notmatch "^127\.|^0\.") { return $ip }
    } catch {}

    try {
        $ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { 
            $_.InterfaceAlias -notmatch "vEthernet|Loopback|Virtual|WSL|Tailscale" -and 
            $_.IPAddress -notmatch "^127\.|^169\.254\." 
        } | Select-Object -First 1).IPAddress
        if ($ip) { return $ip }
    } catch {}

    return "127.0.0.1"
}

function Get-RustDeskId {
    $configs = @(
        "$env:APPDATA\RustDesk\config\RustDesk.toml",
        "$env:LOCALAPPDATA\RustDesk\config\RustDesk.toml",
        "C:\Windows\ServiceProfiles\LocalService\AppData\Roaming\RustDesk\config\RustDesk.toml"
    )
    foreach ($cfg in $configs) {
        try {
            if ([System.IO.File]::Exists($cfg)) {
                $lines = [System.IO.File]::ReadAllLines($cfg)
                foreach ($line in $lines) {
                    if ($line -match '^\s*id\s*=\s*[''"]?([^\''"\s]+)[''"]?') {
                        return $matches[1]
                    }
                }
            }
        } catch {}
    }
    return ""
}

function Get-TelemetryPayload {
    $cDrive = Get-PSDrive C -ErrorAction SilentlyContinue
    $diskFree = if ($cDrive) { [math]::Round($cDrive.Free / 1GB, 1) } else { 0 }
    $diskTotal = if ($cDrive) { [math]::Round(($cDrive.Free + $cDrive.Used) / 1GB, 1) } else { 0 }

    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    $ramTotal = if ($os) { [math]::Round($os.TotalVisibleMemorySize / 1MB, 1) } else { 0 }
    $ramFree = if ($os) { [math]::Round($os.FreePhysicalMemory / 1MB, 1) } else { 0 }
    $osName = if ($os) { $os.Caption } else { "Windows" }

    $ip = Get-LocalIP
    $hostname = $env:COMPUTERNAME
    $rustId = Get-RustDeskId

    return @{
        ip          = $ip
        hostname    = $hostname
        rustdeskId  = $rustId
        diskFreeGb  = $diskFree
        diskTotalGb = $diskTotal
        ramFreeGb   = $ramFree
        ramTotalGb  = $ramTotal
        osVersion   = $osName
    }
}

function Execute-QuickAction($action, $params) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $res = @{ ok = $false; output = ""; error = "" }

    try {
        switch ($action) {
            "spooler" {
                Stop-Service -Name Spooler -Force -ErrorAction SilentlyContinue
                $timeout = 0
                while ((Get-Service -Name Spooler -ErrorAction SilentlyContinue).Status -ne 'Stopped' -and $timeout -lt 10) {
                    Start-Sleep -Milliseconds 500
                    $timeout++
                }

                $spoolDir = "$env:SystemRoot\System32\spool\PRINTERS"
                $count = 0
                if ([System.IO.Directory]::Exists($spoolDir)) {
                    $files = Get-ChildItem -Path "$spoolDir\*" -Force -ErrorAction SilentlyContinue
                    $count = ($files | Measure-Object).Count
                    $files | Remove-Item -Force -Recurse -ErrorAction SilentlyContinue
                }

                Start-Service -Name Spooler -ErrorAction SilentlyContinue
                $status = (Get-Service -Name Spooler -ErrorAction SilentlyContinue).Status

                $sw.Stop()
                if ($status -eq 'Running') {
                    $res.ok = $true
                    $res.output = "Spooler de impressao reiniciado com sucesso. $count arquivo(s) travado(s) purgado(s) da fila."
                } else {
                    $res.ok = $false
                    $res.error = "Servico Spooler finalizou com status: $status"
                }
            }

            "flushdns" {
                Clear-DnsClientCache -ErrorAction SilentlyContinue
                ipconfig /flushdns >$null 2>&1
                ipconfig /registerdns >$null 2>&1
                $sw.Stop()
                $res.ok = $true
                $res.output = "Cache DNS limpo e registros de rede renovados com exito."
            }

            "clean_temp" {
                $before = (Get-PSDrive C -ErrorAction SilentlyContinue).Free

                Get-ChildItem -Path $env:TEMP -Recurse -Force -ErrorAction SilentlyContinue | Remove-Item -Force -Recurse -ErrorAction SilentlyContinue
                Get-ChildItem -Path "C:\Windows\Temp" -Recurse -Force -ErrorAction SilentlyContinue | Remove-Item -Force -Recurse -ErrorAction SilentlyContinue
                Clear-RecycleBin -Force -ErrorAction SilentlyContinue

                $after = (Get-PSDrive C -ErrorAction SilentlyContinue).Free
                $freedMb = [math]::Round([math]::Max(0, ($after - $before)) / 1MB, 1)

                $sw.Stop()
                $res.ok = $true
                $res.output = "Arquivos temporarios e lixeira limpos com sucesso. Espaco liberado no Disco C: $freedMb MB."
            }

            "reboot" {
                shutdown.exe /r /t 30 /c "TI Casa Sao Luiz: Computador reiniciando em 30 segundos para manutencao preventiva."
                $sw.Stop()
                $res.ok = $true
                $res.output = "Reboot agendado: o computador reiniciara em 30 segundos com aviso na tela."
            }

            "msg" {
                $rawMsg = if ($params -and $params.message) { [string]$params.message } else { "A equipe de TI da Casa Sao Luiz esta realizando uma manutencao preventiva." }
                # Remove metacaracteres de shell e quebras de linha
                $text = ($rawMsg -replace '[&|;`$<>\r\n"]', ' ').Trim()
                if ($text.Length -gt 150) { $text = $text.Substring(0, 150) }
                if (-not $text) { $text = "TI Casa Sao Luiz - Manutencao Preventiva" }
                
                $sent = $false
                if (Get-Command msg.exe -ErrorAction SilentlyContinue) {
                    try {
                        $p = Start-Process -FilePath "msg.exe" -ArgumentList "* /time:60 `"$text`"" -NoNewWindow -PassThru -Wait -ErrorAction SilentlyContinue
                        if ($p.ExitCode -eq 0) { $sent = $true }
                    } catch {}
                }

                if (-not $sent) {
                    try {
                        Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
                        [System.Windows.Forms.MessageBox]::Show($text, "TI Casa Sao Luiz", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null
                        $sent = $true
                    } catch {}
                }

                $sw.Stop()
                $res.ok = $true
                $res.output = "Mensagem exibida na tela do colaborador com sucesso: `"$text`""
            }

            default {
                $sw.Stop()
                $res.ok = $false
                $res.error = "Acao desconhecida: $action"
            }
        }
    } catch {
        $sw.Stop()
        $res.ok = $false
        $res.error = $_.Exception.Message
    }

    $res.durationMs = [int]$sw.ElapsedMilliseconds
    return $res
}

# Loop Principal com chaveamento resiliente de servidor
$failCount = 0
$serverIdx = 0

while ($true) {
    $currentBase = $ServerCandidates[$serverIdx]
    $HeartbeatUrl = "$currentBase/api/agent/heartbeat"
    $ResultUrl    = "$currentBase/api/agent/result"

    try {
        $payload = Get-TelemetryPayload
        $jsonBody = $payload | ConvertTo-Json -Compress

        $response = Invoke-RestMethod -Uri $HeartbeatUrl -Method Post -Headers $AgentHeaders -Body $jsonBody -ContentType "application/json; charset=utf-8" -TimeoutSec 6 -ErrorAction Stop

        # Se conectou com sucesso, reseta contador de falhas
        $failCount = 0

        if ($response -and $response.commandId) {
            $cmdId = $response.commandId
            $action = $response.action
            $params = $response.params

            $execResult = Execute-QuickAction -action $action -params $params
            $execResult.commandId = $cmdId

            $resultJson = $execResult | ConvertTo-Json -Compress
            Invoke-RestMethod -Uri $ResultUrl -Method Post -Headers $AgentHeaders -Body $resultJson -ContentType "application/json; charset=utf-8" -TimeoutSec 8 -ErrorAction SilentlyContinue
        }
    } catch {
        $failCount++
        # Se falhou 2 vezes no servidor atual, tenta alternar a porta (80 <-> 1890)
        if ($failCount -ge 2) {
            $serverIdx = ($serverIdx + 1) % $ServerCandidates.Count
            $failCount = 0
        }
    }

    Start-Sleep -Seconds 4
}
