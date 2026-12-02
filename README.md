# Plataforma TI.CSL

![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%2B-336791?style=flat-square&logo=postgresql&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-ES2022-F7DF1E?style=flat-square&logo=javascript&logoColor=black)
![PowerShell](https://img.shields.io/badge/PowerShell-Windows_Agent-5391FE?style=flat-square&logo=powershell&logoColor=white)
![Linux](https://img.shields.io/badge/Deploy-Ubuntu_%2B_PM2-E95420?style=flat-square&logo=ubuntu&logoColor=white)

Sistema interno desenvolvido para centralizar a operacao de Tecnologia da Informacao em uma unica aplicacao web: **Service Desk (ITSM)**, **Monitoramento de Infraestrutura (NOC 24/7)**, **Automacao via WhatsApp (Evolution API)** e **Agente de Manutencao Remota para estacoes Windows**.

> Repositorio disponibilizado para fins de apresentacao tecnica e portfolio de arquitetura. Dados sensiveis, chaves e parametros de rede internos foram substituidos por variaveis de ambiente.

---

## Sumario

- [Visao Geral](#visao-geral)
- [Arquitetura](#arquitetura)
- [Modulos do Sistema](#modulos-do-sistema)
- [Seguranca da Aplicacao](#seguranca-da-aplicacao)
- [Banco de Dados e Rotinas Automaticas](#banco-de-dados-e-rotinas-automaticas)
- [Principais Rotas HTTP](#principais-rotas-http)
- [Stack e Estrutura de Diretorios](#stack-e-estrutura-de-diretorios)
- [Execucao Local e Producao](#execucao-local-e-producao)
- [Testes de Integracao](#testes-de-integracao)

---

## Visao Geral

Em ambientes hospitalares e institucionais, o suporte tecnico costuma lidar com dois gargalos simultaneos: chamados abertos de forma descentralizada (telefone, corredor, mensagens soltas) e falhas de rede/impressao descobertas apenas depois que o setor ja parou.

Este projeto resolve ambos os problemas sobre um servidor HTTP nativo em **Node.js** integrado ao **PostgreSQL**, mantendo baixo consumo de memoria (~45 MB em producao) e atualizacao em tempo real via **Server-Sent Events (SSE)** sem *polling* no navegador.

---

## Arquitetura

```mermaid
flowchart TB
    subgraph Interfaces["Interfaces e Agentes"]
        Portal["Portal do Solicitante (/solicitar)<br/>QR Code, Triagem e CSAT"]
        Desk["Painel de Chamados (/)<br/>Fila SSE, SLA, Acesso Remoto e KPIs"]
        NOC["Painel NOC (/noc)<br/>Topologia, Latencia, Scanner e Wallboard"]
        WinAgent["Agente Windows (csl-agent.ps1)<br/>Coleta WMI/CIM e Acoes Remotas"]
        WhatsApp["Evolution API (WhatsApp)<br/>Notificacoes e Webhooks"]
        PowerBI["Power BI / CSV<br/>Endpoints Analiticos (/bi/*)"]
    end

    subgraph Security["Camada de Controle HTTP"]
        WAF["Filtro WAF, Rotas Honeypot e Quarentena de IP"]
        Headers["Validacao Origin (Anti-CSRF), CSP e Magic Bytes"]
        Session["Sessao HttpOnly (scrypt + timingSafeEqual) e RBAC"]
    end

    subgraph Backend["Servidor Node.js (server.js)"]
        Router["Roteador HTTP + Compressao Gzip"]
        SSE["Canal Server-Sent Events (/events)"]
        Watchdog["Monitoramento NOC (ICMP / TCP / Agente)"]
        Scheduler["Agendador node-cron (SLA, Fechamento, Relatorios, DBA)"]
    end

    subgraph Storage["Persistencia"]
        PG[("PostgreSQL 16+")]
        Snap["Snapshots Locais (.json.gz)"]
        Mail["Relatorios SMTP (Nodemailer)"]
    end

    Interfaces --> WAF --> Headers --> Session --> Router
    Router --> SSE
    Watchdog --> SSE
    Watchdog --> WhatsApp
    Scheduler --> PG
    Scheduler --> Mail
    Router --> PG
    Router --> Snap
    PowerBI --> Router
```

### Correlacao de Quedas no NOC e Atendimento via WhatsApp

```mermaid
sequenceDiagram
    participant SW as Switch de Bloco (Pai)
    participant Hosts as Estacoes do Setor (Filhos)
    participant Srv as Servidor TI.CSL
    participant WA as WhatsApp TI
    participant Tech as Tecnico
    participant Req as Solicitante

    SW--xSrv: Falha de resposta (ICMP/TCP)
    Hosts--xSrv: Sem comunicacao
    Srv->>Srv: Verifica parent_id -> identifica queda no Switch pai
    Srv->>WA: Dispara alerta unico referente ao Switch pai (suprime alertas filhos)

    Req->>Srv: Abre chamado #104 via QR Code da estacao
    Srv->>WA: Notifica abertura do protocolo #104
    Tech->>WA: Envia "assumir 104"
    WA->>Srv: Webhook Evolution API
    Srv->>Req: Informa no WhatsApp que o chamado #104 esta em atendimento
    Tech->>WA: Envia "concluir 104 Cabo de rede substituido"
    WA->>Srv: Atualiza banco, transmite via SSE e encerra protocolo
    Srv->>Req: Envia confirmacao e link de avaliacao CSAT
```

---

## Modulos do Sistema

### 1. Portal de Autoatendimento (`/solicitar`)
Interface publica voltada aos colaboradores dos setores, sem exigencia de login:
- **Identificacao por QR Code**: etiquetas coladas nos ativos abrem o formulario preenchendo automaticamente equipamento, setor e IP.
- **Triagem rapida antes do envio**: exibe orientacoes objetivas conforme a categoria selecionada (ex.: verificacao de cabos ou papel preso na impressora).
- **Anexos de midia**: suporte a colagem direta da area de transferencia (`Ctrl+V`) ou selecao de foto/video de ate 15 MB.
- **Consulta por protocolo e CSAT**: acompanhamento de status pelo numero do chamado (`#ID`) e avaliacao de 1 a 5 estrelas apos a conclusao.

### 2. Console Operacional de Chamados (`/`)
Painel de trabalho diario da equipe tecnica:
- **Fila reativa via SSE**: atualizacao instantanea de novos chamados, mudancas de prioridade e conclusoes em todas as telas abertas, com aviso sonoro para urgencias e contador de **SLA**.
- **Perfis de acesso (`admin` e `tech`)**: aba *Meus Atendimentos*, identificacao do responsavel no card, reclassificacao de categoria/prioridade, notas internas e alteracao da propria senha.
- **Conexao remota integrada**: acionamento direto de **RustDesk, AnyDesk, RDP e VNC** a partir do chamado, resolvendo o endereco/ID pelo inventario de ativos.
- **Fechamento diario e indicadores**: consolidacao de lotes diarios (manual ou agendada as `20:00`), exportacao `.CSV` compativel com Excel, envio automatico de relatorio semanal por e-mail e rotas `/bi/*` para **Power BI**.
- **Diagnostico da infraestrutura**: painel administrativo com metricas de memoria, disco, latencia do banco, pareamento QR Code do WhatsApp, geracao de snapshots `.json.gz` e execucao manual de `VACUUM ANALYZE`.

### 3. Centro de Operacoes de Rede - NOC (`/noc`)
Monitoramento continuo de switches, servidores, impressoras, relogios de ponto e computadores:
- **Sondagem combinada**: prioriza *heartbeat* recente do agente Windows e teste de porta TCP antes de recorrer a pacotes ICMP, com controle de cadencia (`runWithPacing`) para nao sobrecarregar firewalls internos.
- **Arvore de dependencia (`parent_id`)**: vincula estacoes e impressoras ao switch correspondente para evitar tempestades de alertas quando um ponto concentrador fica indisponivel.
- **Regime de expediente**: diferencia ativos `24x7` de maquinas administrativas com janela comercial, evitando alertas falsos fora do expediente.
- **Historico de disponibilidade e MTTR**: graficos *sparkline* de latencia, registro de quedas em `equipment_outages` e calculo de tempo medio de reparo.
- **Descoberta de sub-rede**: varredura sob demanda que sinaliza enderecos IP ativos nao cadastrados no inventario oficial (*rogue devices*).
- **Agente Windows (`csl-agent.ps1`)**: servico leve em PowerShell que informa uso de Disco `C:` e RAM e executa cinco rotinas remotas homologadas sem assumir a tela do usuario:
  - Reinicio e limpeza da fila do *Spooler* de impressao;
  - Limpeza de cache DNS (`ipconfig /flushdns` e registro de rede);
  - Remocao de arquivos temporarios (`%TEMP%` e lixeira);
  - Exibicao de aviso na tela da estacao;
  - Agendamento de reinicializacao com aviso previo.

### 4. Automacao Bidirecional no WhatsApp
Integracao com a **Evolution API** para operacao em deslocamento:
- Envio automatico de alertas de chamados urgentes, estouro de SLA (> 30 min) e quedas/retornos de ativos criticos no NOC.
- Recebimento de comandos via webhook: responder `assumir <id>` ou `concluir <id> <descricao>` no WhatsApp atualiza o chamado no PostgreSQL, reflete nos paineis web e notifica o solicitante.

---

## Seguranca da Aplicacao

Controles implementados diretamente no backend (`server.js`) e no agente de estacao:

- **Autenticacao e Sessao**: hash de senhas com `crypto.scryptSync` (512 bits + salt individual de 128 bits), comparacao em tempo constante via `crypto.timingSafeEqual`, cookies `HttpOnly` / `SameSite=Lax` e bloqueio temporario apos tentativas consecutivas invalidas.
- **Consultas Parametrizadas**: todas as operacoes SQL no driver `pg` utilizam parametros posicionais (`$1, $2...`), prevenindo injecao de SQL.
- **Filtro WAF e Rotas Honeypot**: inspecao de URLs e payloads contra padroes de SQLi, XSS e Path Traversal. Requisicoes a caminhos de varredura automatizada (`/.env`, `/.git`, `/wp-admin`, `/phpmyadmin`) colocam o IP de origem em quarentena temporaria (`HTTP 403`) e registram alerta.
- **Cofre de Acesso Remoto**: senhas padrao de acesso remoto nao sao enviadas no codigo HTML/JS; a URI de conexao e montada sob demanda na rota autenticada `/remote-launch` e registrada na auditoria.
- **Validacao Binaria de Anexos (*Magic Bytes*)**: verificacao dos bytes iniciais do buffer em memoria antes da gravacao em disco, rejeitando executaveis (`MZ`, `ELF`) ou scripts renomeados como imagem/video.
- **Hardening HTTP e Isolamento de Processos**: validacao de cabecalhos `Origin`/`Referer` contra CSRF, `Content-Security-Policy (CSP)`, confinamento de arquivos estaticos ao diretorio `/public` e uso exclusivo de `child_process.execFile` (sem invocacao de shell) apos validacao `net.isIP()`.
- **Trilha de Auditoria (`audit_logs`)**: registro persistente de logins, bloqueios de seguranca, conexoes remotas, acoes rapidas em estacoes e alteracoes administrativas.

---

## Banco de Dados e Rotinas Automaticas

```mermaid
erDiagram
    USERS ||--o{ SESSIONS : "possui"
    DAY_CLOSURES ||--o{ TASKS : "agrupa"
    TASKS ||--o{ TASK_HISTORY : "historico"
    EQUIPMENTS ||--o{ EQUIPMENTS : "parent_id"
    EQUIPMENTS ||--o{ EQUIPMENT_OUTAGES : "quedas"

    USERS {
        bigserial id PK
        varchar username UK
        text password_hash
        varchar role
        boolean active
    }
    SESSIONS {
        varchar token PK
        bigint user_id FK
        timestamptz expires_at
    }
    TASKS {
        bigserial id PK
        varchar title
        varchar category
        varchar priority
        varchar status
        varchar assigned_to
        varchar requester
        varchar sector
        smallint csat_rating
        bigint closure_id FK
        timestamptz created_at
    }
    TASK_HISTORY {
        bigserial id PK
        bigint task_id FK
        varchar by_username
        varchar action
        text text
        timestamptz at
    }
    DAY_CLOSURES {
        bigserial id PK
        date closure_date
        varchar closed_by
        int task_count
    }
    EQUIPMENTS {
        bigserial id PK
        varchar name
        varchar sector
        varchar type
        varchar ip
        integer port
        bigint parent_id FK
        boolean is_critical
        varchar schedule_mode
    }
    EQUIPMENT_OUTAGES {
        bigserial id PK
        bigint equipment_id FK
        timestamptz started_at
        timestamptz ended_at
        int duration_seconds
    }
    AUDIT_LOGS {
        bigserial id PK
        varchar username
        varchar client_ip
        varchar category
        varchar action
        varchar status
        timestamptz created_at
    }
```

### Agendamentos (`cron.js` e `server.js`)
- **A cada 5 minutos**: verificacao de violacao de SLA em chamados urgentes em aberto ha mais de 30 minutos.
- **Diariamente as `20:00`**: fechamento automatico em lote dos chamados concluidos no dia.
- **Diariamente as `03:30`**: rotina de manutencao do PostgreSQL (expurgo de logs de auditoria > 90 dias, incidentes encerrados > 180 dias, sessoes expiradas e execucao de `VACUUM ANALYZE` nas tabelas principais).
- **Sexta-feira as `19:00`**: compilacao e envio por SMTP do relatorio executivo semanal em HTML.
- **A cada 24 horas**: geracao de snapshot completo compactado (`.json.gz`) com retencao rotativa dos ultimos 10 arquivos em `/backups`.

---

## Principais Rotas HTTP

| Modulo | Metodo e Rota | Perfil | Descricao |
| :--- | :--- | :---: | :--- |
| **Portal** | `POST /public/tasks` | Publico | Abertura de chamado com validacao de anexo e notificacao. |
| **Portal** | `GET /public/tasks/:id` | Publico | Consulta de status e historico por numero de protocolo. |
| **Portal** | `POST /public/tasks/:id/csat` | Publico | Registro de avaliacao de atendimento (1 a 5). |
| **SSE** | `GET /events` | `admin`, `tech` | Stream de eventos em tempo real (fila e status NOC). |
| **Chamados** | `GET /tasks` / `POST /tasks` | `admin`, `tech` | Listagem da fila ativa e abertura interna. |
| **Chamados** | `POST /tasks/:id/claim` | `admin`, `tech` | Atribuicao do chamado ao tecnico logado. |
| **Chamados** | `PUT /tasks/:id/edit` | `admin`, `tech` | Edicao e reclassificacao de prioridade/categoria. |
| **Chamados** | `POST /closures/close-day` | `admin`, `tech` | Fechamento diario em lote. |
| **Remoto** | `POST /remote-launch` | `admin`, `tech` | Geracao autenticada de URI para RustDesk/AnyDesk/RDP/VNC. |
| **NOC** | `GET /equipments/ping` | `admin`, `tech` | Status atual dos equipamentos monitorados. |
| **NOC** | `POST /equipments/:id/diagnose` | `admin` | Diagnostico de conectividade (ICMP, porta TCP e rota). |
| **NOC** | `POST /equipments/:id/quick-action` | `admin` | Envio de comando de manutencao ao agente Windows. |
| **NOC** | `POST /network/scan` | `admin` | Varredura de sub-rede e identificacao de IPs nao cadastrados. |
| **Agente** | `POST /api/agent/heartbeat` | Token | Recebimento de telemetria da estacao e despacho de acoes. |
| **Admin** | `GET /admin/health` | `admin` | Metricas do banco, processo Node.js, disco e backups. |
| **Admin** | `POST /admin/db-maintenance` | `admin` | Execucao sob demanda de retencao e `VACUUM ANALYZE`. |
| **BI** | `GET /bi/tasks` / `GET /bi/closures` | `X-BI-Key` | Extracao estruturada para integracao com Power BI. |

---

## Stack e Estrutura de Diretorios

- **Backend**: Node.js (`http`, `crypto`, `zlib`, `net`, `child_process.execFile`), `pg`, `node-cron`, `nodemailer`, `qrcode`
- **Banco de Dados**: PostgreSQL 16+ (SQL e PL/pgSQL)
- **Frontend**: JavaScript (ES2022+), HTML5, CSS3, Server-Sent Events (SSE)
- **Automacao e Infraestrutura**: PowerShell 5.1+ (Windows), Bash (Ubuntu Linux), PM2 + `systemd`, Docker Compose (Evolution API)

```text
plataforma-ti-csl/
├── server.js                     # Servidor HTTP, rotas, WAF, SSE, monitoramento NOC e manutencao DB
├── db.js                         # Pool de conexoes PostgreSQL
├── schema.sql                    # Definicao idempotente de tabelas, constraints e indices
├── migration_closure.sql         # Script complementar de migracao de fechamentos
├── cron.js                       # Rotinas agendadas (SLA, fechamento diario, relatorio semanal, DBA)
├── alerts.js                     # Integracao com Evolution API (WhatsApp) e canais secundarios
├── mailer.js                     # Construcao e envio de relatorios HTML via SMTP
├── manage-users.js               # Utilitario CLI para administracao de usuarios e senhas
├── reset.js                      # Script administrativo para limpeza de base de homologacao
├── ecosystem.config.js           # Manifesto de execucao para o PM2
├── docker-compose-evolution.yml  # Definicao do container Evolution API
├── setup-infra.sh                # Provisionamento inicial em servidor Ubuntu
├── backup-db.sh                  # Dump agendado via pg_dump + gzip
├── test_noc_and_system.js        # Suite de testes de integracao e verificacao estatica
├── .env.example                  # Exemplo das variaveis de ambiente necessarias
└── public/
    ├── index.html                # Painel de chamados, indicadores e saude da infraestrutura
    ├── noc.html                  # Painel NOC e modo Wallboard
    ├── solicitar.html            # Portal publico de abertura e acompanhamento
    ├── login.html                # Tela de autenticacao
    ├── csl-agent.ps1             # Agente de telemetria e manutencao para Windows
    └── theme.css                 # Variaveis visuais compartilhadas
```

---

## Execucao Local e Producao

### Requisitos
- Node.js `v18+` (recomendado `v20 LTS`)
- PostgreSQL `v14+`
- Docker Compose *(opcional, para uso da Evolution API)*

### Passos de configuracao

```bash
git clone https://github.com/fox0-dev/plataforma-ti-csl.git
cd plataforma-ti-csl
npm install
```

Crie o banco e aplique o schema inicial:

```bash
sudo -u postgres psql -c "CREATE USER chamados_user WITH PASSWORD 'sua_senha';"
sudo -u postgres psql -c "CREATE DATABASE chamados_db OWNER chamados_user;"
psql -U chamados_user -h 127.0.0.1 -d chamados_db -f schema.sql
```

Configure o arquivo `.env` a partir do modelo e crie o usuario administrador:

```bash
cp .env.example .env
npm run users -- add admin sua_senha admin
```

Inicie o servidor localmente ou via PM2 em producao:

```bash
# Execucao direta
npm start

# Producao com PM2
pm2 start ecosystem.config.js
pm2 save
```

Enderecos padrao (`PORT=1890`):
- Painel Operacional: `http://localhost:1890/`
- Portal do Solicitante: `http://localhost:1890/solicitar`
- Painel NOC: `http://localhost:1890/noc`

---

## Testes de Integracao

A suite `test_noc_and_system.js` possui um mock em memoria do banco para execucao rapida sem depender de uma instancia PostgreSQL externa:

```bash
npm test
```

Cobertura executada pelo script:
1. Validacao sintatica de todos os scripts inline e verificacao de referencias `getElementById` nos quatro arquivos HTML;
2. Autenticacao, cookies de sessao, compressao Gzip, cabecalhos HTTP e rotina `/admin/db-maintenance`;
3. Cadastro hierarquico de ativos (`parent_id`), sondas ICMP/TCP, diagnostico de host, scanner de rede, stream SSE e autenticacao do agente Windows;
4. Ciclo completo de chamado publico, processamento de comandos via webhook do WhatsApp (`assumir` e `concluir`), nota CSAT e impressao de etiquetas QR Code;
5. Bloqueio de rotas honeypot e SQLi pelo WAF, quarentena de IP, rejeicao de executavel camuflado via Magic Bytes, protecao Anti-CSRF e segregacao de permissoes entre `admin` e `tech`.

---

Desenvolvido por **Fox0**.
