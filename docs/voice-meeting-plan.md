# Plano Arquitetural — Reuniões por Voz em Tempo Real

- **Status**: Proposto (Fase 1 verificada no repositório e no host `nexus-2`)
- **Idioma**: pt-BR
- **Escopo**: Chamadas e reuniões por voz em tempo real entre pessoas e N agentes dinâmicos em canais no mesmo host (`nexus-2`).

---

## 1. Estado Atual (Fase 1 Verificada)

### 1.1 Git e estado da árvore
- Branch `main` alinhada ao commit `1da30b4358` (*Merge pull request #27 from gabedsam01/sync/upstream-2026-12-07*, em `2026-12-07`).
- Comparação local `HEAD...upstream/main` = `188 0` (188 commits à frente, 0 atrás da referência local `f10ec2b8c8`; sem `git fetch` remoto).
- Branch de trabalho: `feat/realtime-voice-meetings`.

### 1.2 Áudio e fala existentes (ADR 0100 — apenas assíncrono)
O suporte atual cobre exclusivamente mensagens de voz gravadas e transcritas em lote (*batch*):
- **Schema do banco**: [`packages/db/src/schema/voice.ts`](../packages/db/src/schema/voice.ts) define a tabela `voice_clips` (`voiceClips`), mantendo registros mesmo após expiração do blob para contabilização e histórico.
- **Engine de voz**: [`packages/engine/src/voice.ts`](../packages/engine/src/voice.ts) processa o job assíncrono `voice.transcribe`, chama `firstWords` e publica a mensagem via `postPersonMessage`. A configuração de fala fica em [`packages/engine/src/speech-settings.ts`](../packages/engine/src/speech-settings.ts) e o helper local em [`packages/engine/src/speech-local.ts`](../packages/engine/src/speech-local.ts).
- **Adapters e catálogo de modelos**:
  - [`packages/adapters/src/speech.ts`](../packages/adapters/src/speech.ts) expõe `SpeechEngine` com apenas o método `file()` (gravação finalizada). Não existe método para áudio em streaming.
  - [`packages/adapters/src/speech-models.ts`](../packages/adapters/src/speech-models.ts) implementa `createSpeechModelCatalog` com leitura dinâmica das APIs dos provedores, cache com TTL de 1 hora e janela de nova tentativa de 5 minutos, além do fallback estático `SPEECH_MODELS`.
- **Rotas HTTP**: [`apps/server/src/routes/app/voice.ts`](../apps/server/src/routes/app/voice.ts) recebe uploads multipart e entrega os clipes armazenados.
- **Serviço local opcional**: [`deploy/speech/server.py`](../deploy/speech/server.py) executa NVIDIA Parakeet TDT 0.6B v3 (`int8` em ONNX Runtime) com `Whisper tiny` em ONNX para identificação de idioma nos primeiros 30 s.
- **Ausências confirmadas hoje**: não há WebRTC, LiveKit, chamadas em tempo real, SIP ou TTS em lugar algum do código (`elevenlabs` atual é exclusivamente Scribe STT).

### 1.3 Chat em tempo real vs. Live Files
- [`packages/live`](../packages/live/package.json) (`@agenteschat/live`) utiliza CRDT `yjs` e `y-protocols` exclusivamente para edição colaborativa de Live Files (`/api/live`), **não** para transporte de chat em tempo real.
- O tempo real do chat é 100% WebSocket em [`apps/server/src/realtime/ws.ts`](../apps/server/src/realtime/ws.ts) (`/api/ws`) com cliente em [`packages/client/src/realtime/connection.ts`](../packages/client/src/realtime/connection.ts) (`RealtimeConnection`).

### 1.4 Execução e roteamento de agentes
- **Roteamento de texto**: [`packages/engine/src/router.ts`](../packages/engine/src/router.ts) define `DEFAULT_ROUTER_POLICY.maxAgents: 4`, `selectAgents` e `routeMessage`. Esse limite vale apenas para auto-roteamento em texto sem menção explícita; **reuniões por voz suportam N agentes dinâmicos** (sem teto fixo de 4) selecionados e ajustados pelo usuário antes e durante a chamada.
- **Execução de runs**:
  - [`packages/engine/src/executor.ts`](../packages/engine/src/executor.ts) orquestra `executeRun`, `thinkOnce` e `postAgentMessage`.
  - [`packages/engine/src/brains/model.ts`](../packages/engine/src/brains/model.ts) implementa `ModelBrain` (método interno `turn`), consumindo `gateway.stream({ onDelta })`.
  - [`packages/engine/src/gateway.ts`](../packages/engine/src/gateway.ts) expõe `createModelGateway` e `gateway.stream`.
  - [`packages/engine/src/tools/gateway.ts`](../packages/engine/src/tools/gateway.ts) expõe `createToolGateway`, integrado com [`packages/engine/src/connectors/mcp.ts`](../packages/engine/src/connectors/mcp.ts), [`packages/engine/src/approvals.ts`](../packages/engine/src/approvals.ts) (`publishApproval`) e [`packages/engine/src/context.ts`](../packages/engine/src/context.ts) (`buildRunContext`).

---

## 2. Arquitetura de VPS Única (`nexus-2`)

Toda a pilha em tempo real roda na própria VPS única **`nexus-2`** (sem dependência de segunda VPS):

- **Especificação verificada de `nexus-2`**:
  - Oracle Cloud ARM64 (`aarch64`), 2 vCPUs `Neoverse-N1`, 11 GiB RAM (8,8 GiB disponíveis), 8 GiB swap (11,8 MiB em uso) e 141 GiB de disco livre.
  - Contêineres em execução observados no host: `squad-chat-agentes-1`, `squad-chat-caddy-1`, `squad-chat-postgres-1`, `squad-chat-gemini-image-1` e `squad-chat-mcp-sandbox-1`.

### 2.1 Latência medida a partir de `nexus-2` (São Paulo)

| Destino | TCP | TLS | TTFB | Observação |
| :--- | ---: | ---: | ---: | :--- |
| `api.openai.com` | 3 ms | 32 ms | 39 ms | Menor TTFB medido a partir de SP |
| `openrouter.ai` | 3 ms | 31 ms | 43 ms | Proxy unificado com baixa latência |
| `api.groq.com` | 3 ms | 32 ms | 213 ms | Excelente para Whisper pós-VAD HTTP |
| `api.elevenlabs.io` | 3 ms | 58 ms | 342 ms | Borda próxima; TTFB moderado |
| `api.assemblyai.com` | 127 ms | 244 ms | 358 ms | STT streaming + TTS streaming (`us`) |
| `api.deepgram.com` | 133 ms | 261 ms | 383 ms | STT Nova-3/Flux + TTS Aura-2/Flux |
| `api.soniox.com` | 361 ms | 479 ms | 592 ms | Maior RTT; viável como opção secundária |

### 2.2 Fluxo ponta a ponta em streaming

```text
Microfone (Web / Desktop / Mobile)
  │ WebRTC (Opus)
  ▼
LiveKit SFU (container `livekit` em `nexus-2`, profile `voice`)
  │ faixa de áudio do participante
  ▼
Silero VAD (endpointing + detecção de barge-in)
  │ frames / segmentos de fala
  ▼
Streaming STT (nuvem ou fallback local)
  │ transcrição parcial/final + publicação via `postPersonMessage`
  ▼
Coordenador de Reunião + Engine (`buildRunContext`, `ModelGateway.stream({ onDelta })`)
  │ chunking incremental por sentença (preservando instructions, MCP tools, memória, skills e approvals)
  ▼
Streaming TTS (nuvem ou fallback local) + publicação via `postAgentMessage`
  │ áudio PCM/Opus em streaming
  ▼
LiveKit SFU (faixa de áudio do agente) ──▶ Ouvinte (WebRTC)
```

- **Fidelidade ao agente**: cada agente participante da reunião usa o mesmo contexto, `instructions`, ferramentas MCP (`connectors/mcp.ts`), memória, skills e regras de aprovação (`approvals.ts`) do chat textual.
- **Persistência no canal**: ao término da fala do usuário e da resposta do agente, as transcrições consolidadas são gravadas no canal correspondente (`postPersonMessage` / `postAgentMessage`), mantendo o histórico pesquisável e contínuo após o fim da chamada.
- **Fallback leve local na própria VPS**:
  - **STT local**: `faster-whisper tiny` (ou `base`, ou o serviço `Parakeet` existente em `deploy/speech/server.py` quando habilitado).
  - **TTS local**: `Kokoro` (~82M parâmetros) ou `Piper` em ONNX, dimensionados para rodar em CPU ARM64 sem estourar memória.

---

## 3. Provedores e Listagem Dinâmica Automática

Seguindo o padrão estabelecido em [`packages/adapters/src/speech-models.ts`](../packages/adapters/src/speech-models.ts) (`createSpeechModelCatalog`, cache em memória por 1 hora, retry em 5 minutos em caso de falha e fallback seguro apenas quando a consulta remota falhar), **todos os modelos de STT e TTS (e vozes de TTS) devem ser consultados dinamicamente nas APIs dos provedores**. Isso garante que novos modelos apareçam sem release e que o usuário nunca fique preso a modelos fixos ou mais caros.

### 3.1 Provedores de STT em streaming

| Provedor | Transporte / Protocolo | Descoberta dinâmica | Modelos de referência |
| :--- | :--- | :--- | :--- |
| `local` | HTTP / WS interno | Configurado via URL/modelo local | `faster-whisper tiny`, `faster-whisper base`, `Parakeet`, URL customizada |
| `assemblyai` | WebSocket Universal-Streaming | Catálogo dinâmico / defaults do provedor | `assemblyai-stt-3-7` e variantes correntes |
| `elevenlabs` | WebSocket Scribe Live | `GET /v1/models` filtrado por `scribe_*` / realtime | Scribe Live / Scribe correntes |
| `soniox` | WebSocket `real_time` | `GET /v1/models` (`transcription_mode`) | Modelos `real_time` retornados pela API |
| `deepgram` | WebSocket streaming | `GET /v1/models` (`stt`) | `nova-3`, `flux` |
| `openai` | Realtime / Transcribe streaming | `GET /v1/models` filtrado por `transcribe` / `realtime` | Modelos de transcrição / realtime ativos |
| `groq` | HTTP pós-VAD ultrarrápido | `GET /openai/v1/models` | `whisper-large-v3-turbo` (ref.: 20 req/min, 7200 s/h) |
| `openrouter` | HTTP `/audio/transcriptions` | `GET /api/v1/models?output_modalities=transcription` | Modelos listados dinamicamente |

### 3.2 Provedores de TTS em streaming

| Provedor | Transporte / Endpoint | Descoberta dinâmica | Observações técnicas |
| :--- | :--- | :--- | :--- |
| `local` | HTTP / WS interno | URL e modelo locais configurados | `Kokoro` (82M), `Piper`, ou URL customizada |
| `assemblyai` | `wss://tts.us.assemblyai.com/v1/ws` + `POST /v1/audio/speech` (OpenAI-compatible) | Modelos + vozes da API | `assemblyai-tts-1-1` padrão em 25 idiomas (incl. `pt-BR`) e `assemblyai-tts-1`; `sample_rate` `8000`/`16000`/`22050`/`24000` (padrão)/`44100`/`48000`; timestamps por palavra e barge-in |
| `openrouter` | `POST /api/v1/audio/speech` | `GET /api/v1/models?output_modalities=speech` + `/api/v1/audio/speech/models` | Permite selecionar qualquer modelo/voz listado |
| `elevenlabs` | WebSocket / HTTP streaming | `GET /v1/models` + `GET /v1/voices` | Seleção dinâmica de modelo e voz |
| `openai` | `POST /v1/audio/speech` (streaming) | `GET /v1/models` filtrado por `tts` / `speech` | Menor TTFB observado em SP (39 ms) |
| `deepgram` | WebSocket / HTTP streaming | `GET /v1/models` (`tts`, Aura-2 / Flux) | Catálogo dinâmico Aura-2 / Flux |

- **Exclusão explícita**: **Groq fica fora do TTS** (não oferece TTS em `pt-BR`).
- **Fallback automático por etapa**: falha de rede, HTTP 5xx ou HTTP 429 em STT ou TTS aciona fallback automático independente para `local` naquela etapa, sem derrubar a reunião.
- **Segredos**: chaves residem exclusivamente em variáveis de ambiente ou em `instance_secrets` cifrados no banco ([`packages/db/src/schema/instance-secrets.ts`](../packages/db/src/schema/instance-secrets.ts)), nunca em código ou payloads enviados ao navegador/mobile.

---

## 4. UI e Pontos Exatos de Integração no Código Atual

### 4.1 Configurações de Reuniões (`Reuniões` ao lado de `Voz`)
- **Navegação e registro de seções**:
  - [`packages/client/src/lib/settings-nav.ts`](../packages/client/src/lib/settings-nav.ts): registrar a seção de reuniões em `SETTINGS_PARTS` ao lado de `voice` (atualmente mapeada em `general`, exibida como **Sobre você** no workspace pessoal em [`packages/client/src/lib/personal-view.ts`](../packages/client/src/lib/personal-view.ts) e **Geral** no modo equipe) para que apareça como aba contígua na tela de configurações.
  - [`apps/web/src/pages/settings-sections.ts`](../apps/web/src/pages/settings-sections.ts): incluir o identificador da nova seção em `SettingsSection` e `SETTINGS_SECTIONS`.
  - [`apps/web/src/pages/SettingsPage.tsx`](../apps/web/src/pages/SettingsPage.tsx): renderizar o componente da aba `Reuniões`.
  - **Novo componente**: `apps/web/src/components/MeetingSettings.tsx` para escolha independente de provedor/modelo de STT streaming, provedor/modelo/voz de TTS streaming, fallback local e preferências de VAD/barge-in.

### 4.2 Entrada pelo canal e palco da reunião
- **Botão de ligação no cabeçalho**: [`apps/web/src/components/ChannelHeader.tsx`](../apps/web/src/components/ChannelHeader.tsx) e [`apps/web/src/pages/ChannelPage.tsx`](../apps/web/src/pages/ChannelPage.tsx) recebem o ícone/ação para iniciar ou entrar na reunião do canal atual.
- **Palco estilo Google Meet**: `apps/web/src/components/meeting/MeetingStage.tsx` (novo) exibindo participantes humanos e agentes em grade/destaque de orador ativo, controles de microfone, mudo, encerrar chamada, status de ferramentas/aprovações e transcrição ao vivo opcional.
- **Painel lateral de N agentes dinâmicos**: `apps/web/src/components/meeting/MeetingParticipants.tsx` (novo), seguindo o layout, tipografia e padrões de [`apps/web/src/components/members/MembersColumn.tsx`](../apps/web/src/components/members/MembersColumn.tsx), permitindo convidar, ativar ou remover **N agentes dinâmicos** antes e durante a reunião, sem limite fixo de 4 agentes.

### 4.3 Backend, Engine, Config e Deploy
- **Novo pacote de mídia/voz em tempo real**: `packages/voice/*` — cliente LiveKit server-side, geração de tokens JWT de sala, pipeline Silero VAD, adaptadores streaming de STT/TTS com catálogos dinâmicos e controlador de barge-in / fila de fala.
- **Engine**:
  - `packages/engine/src/meeting-settings.ts`: leitura, validação e teste de credenciais/provedores de reunião (espelhando `speech-settings.ts`).
  - `packages/engine/src/meetings.ts`: ciclo de vida da sala, lista dinâmica de agentes participantes, coordenação de turno, ponte com `buildRunContext` / `executeRun` / `gateway.stream({ onDelta })` e gravação final no canal.
- **API HTTP**: `apps/server/src/routes/app/meetings.ts` — criação/entrada em reunião, emissão de token LiveKit, atualização dinâmica de agentes na chamada e listagem dinâmica de modelos/vozes TTS/STT.
- **Configuração e Deploy**:
  - [`packages/config/src/schema.ts`](../packages/config/src/schema.ts) (com regeneração de `.env.example` via `bun run docs:env`).
  - [`docker-compose.yml`](../docker-compose.yml): serviço opcional `livekit` (`livekit/livekit-server:v1.8.4`) sob `profiles: ["voice"]` na rede `voice`.

---

## 5. Schema de Config, Orçamento de Latência, Riscos e Fora de Escopo

### 5.1 Schema de Config (`packages/config/src/schema.ts`)

Variáveis existentes reaproveitadas (já definidas em `packages/config/src/schema.ts`):
- Chaves de provedores já declaradas para voz: `ASSEMBLYAI_API_KEY`, `ELEVENLABS_API_KEY`, `SONIOX_API_KEY`, `GROQ_API_KEY`, `OPENAI_SPEECH_API_KEY`, `DEEPGRAM_API_KEY`, `OPENROUTER_SPEECH_API_KEY`, `LOCAL_SPEECH_URL`, `LOCAL_SPEECH_MODEL`, `LOCAL_SPEECH_API_KEY`.

Variáveis novas planejadas para reuniões e LiveKit (a serem validadas no schema Zod e documentadas via `bun run docs:env`):
- `LIVEKIT_URL`: URL WebSocket/HTTP interna ou pública do servidor LiveKit (ex.: `ws://livekit:7880` ou `wss://livekit.example.com`).
- `LIVEKIT_PUBLIC_URL`: URL WebSocket pública entregue aos navegadores quando diferente da URL interna do container `agentes`.
- `LIVEKIT_API_KEY` e `LIVEKIT_API_SECRET` (`secret: true`): par de credenciais para emissão de tokens e configuração de `LIVEKIT_KEYS` no container `livekit`.
- `MEETING_STT_ENGINE` / `MEETING_TTS_ENGINE`: ordem ou escolha padrão de provedores em reuniões, com fallback automático para `local`.
- `LOCAL_TTS_URL` / `LOCAL_TTS_MODEL` / `LOCAL_TTS_VOICE` / `LOCAL_TTS_API_KEY` (`secret: true`): endpoint compatível com OpenAI `/v1/audio/speech` para Kokoro/Piper local.
- Portas e limites opcionais no Compose: `LIVEKIT_HOST_PORT` (`7880`), `LIVEKIT_RTC_TCP_PORT` (`7881`), `LIVEKIT_UDP_RANGE` (`50000-50100`), `LIVEKIT_CPUS` (`1`), `LIVEKIT_MEMORY` (`1g`).

### 5.2 Orçamento de Latência Estimado (`nexus-2`)

Alvo operacional: **~1,5 s a 2,2 s** até o primeiro áudio audível da resposta (TTFA) com STT streaming + modelo rápido (ex.: Claude Haiku ou equivalente de baixa latência) + TTS streaming:

| Etapa do pipeline | Faixa estimada | Notas de `nexus-2` |
| :--- | ---: | :--- |
| Silero VAD (fim de fala / *endpointing*) | 250 – 350 ms | Janela conservadora (~300 ms) para evitar cortes no meio da frase |
| STT streaming (fechamento pós-VAD) + rede | 150 – 350 ms | Menor em OpenAI/OpenRouter (~39–43 ms TTFB); maior em Deepgram/AssemblyAI (~358–383 ms TTFB) |
| LLM TTFT + 1ª sentença completa (`onDelta`) | 450 – 850 ms | Chunking por pontuação (`.`, `?`, `!`) assim que a primeira frase fecha |
| TTS streaming (1º chunk de áudio) + rede | 250 – 450 ms | OpenAI/ElevenLabs/AssemblyAI em streaming; áudio entregue direto ao LiveKit local |
| Jitter buffer WebRTC + playback cliente | 50 – 150 ms | LiveKit SFU no próprio host `nexus-2` |
| **Total estimado (TTFA)** | **~1,5 s – 2,2 s** | Aumenta com fallback local em 2 vCPUs ARM64 ou uso de provedores com RTT elevado (ex.: Soniox 592 ms TTFB) |

### 5.3 Riscos e Mitigações

1. **Teto de CPU/RAM na VPS única ARM64 (`2 vCPUs`, `11 GiB RAM`)**:
   - *Risco*: executar STT local + TTS local ao mesmo tempo em que Postgres e `agentes` atendem requisições e MCPs pode saturar CPU e causar jitter no áudio.
   - *Mitigação*: isolar `livekit` com `cpus: 1` e `mem_limit: 1g`, priorizar modelos enxutos no fallback local (`faster-whisper tiny` + `Kokoro`/`Piper`) e preferir provedores remotos de baixo TTFB quando houver chaves configuradas.
2. **Barge-in e coordenação de turno com N agentes**:
   - *Risco*: interrupção do usuário no meio da fala de um agente ou múltiplos agentes tentando responder simultaneamente gerarem cacofonia.
   - *Mitigação*: controlador de turno único por sala (*floor control*); ao detectar fala humana no VAD, abortar imediatamente via `AbortController` tanto o stream LLM quanto a síntese TTS e limpar a faixa de saída no LiveKit; rotear o próximo turno apenas para o(s) agente(s) direcionado(s), reproduzindo respostas sequencialmente se mais de um responder.
3. **Aprovações humanas (`approvals.ts`) durante chamada ao vivo**:
   - *Risco*: uma ferramenta bloqueada por aprovação (`publishApproval`) pode deixar o usuário aguardando silêncio sem saber que precisa aprovar na UI.
   - *Mitigação*: sinalizar na interface da reunião o card de aprovação pendente e emitir aviso falado curto informando que a execução aguarda confirmação na tela.
4. **Conectividade UDP/ICE por trás de firewall OCI**:
   - *Risco*: WebRTC falhar se as portas UDP `50000-50100` e TCP `7881` não estiverem liberadas nas Security Lists / `iptables` da instância.
   - *Mitigação*: documentar a abertura de `7880/tcp` (ou proxy TLS), `7881/tcp` (ICE/TCP fallback) e `50000-50100/udp`, mantendo `use_external_ip: true` no LiveKit.
5. **Suporte nativo mobile (`@livekit/react-native`)**:
   - *Risco*: exige módulos nativos e novo *prebuild* no app Expo (`apps/mobile`).
   - *Mitigação*: postergar o cliente nativo mobile para uma fase dedicada após estabilização em Web/Desktop.

### 5.4 Fora de Escopo (Entrega Inicial)
- Integração telefônica via SIP / PSTN.
- Fala simultânea sobreposta entre múltiplos agentes na mesma sala.
- Prebuild nativo WebRTC para mobile (`@livekit/react-native`).
