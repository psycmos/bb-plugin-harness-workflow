# DEFESA · Loja KV de Nós (`harness:nodes:v1`), Validação de Origem Fail-Closed e Conector SSE

- **Data:** 2026-12-17
- **Âmbito:** `bb-plugin-harness-workflow` (`src/server/nodes-store.ts`, `src/server/nodes-conector.ts`, `src/server/nodes-rpc.ts`)
- **Estado:** Activo e validado por testes automatizados

## 1. Problema e Motivação

O plugin não tinha forma declarativa de descobrir nem observar nós `bb-deploy` em tempo real (ponto cego C15):

1. **Risco SSRF e fuga de credenciais (F11):** permitir URLs arbitrárias na configuração de nós abriria o servidor do plugin a pedidos para hosts públicos, serviços de metadados cloud (link-local), URLs com credenciais (`user:pass@`) ou tokens em query strings (`?token=`).
2. **Risco de fuga de segredos em frames SSE (F2):** aceitar payloads arbitrários de uma corrente SSE externa sem lista fechada de campos poderia propagar tokens ou campos inesperados para a UI via `bb.realtime.publish`.
3. **Risco de rajadas e exaustão de memória (F1):** frames SSE sem limite de tamanho ou buffers de linha sem tecto permitiriam consumo ilimitado de memória.
4. **Resiliência a cortes de rede (F9):** quando a ligação SSE a um nó cai, a UI precisa de preservar a última fotografia conhecida (`lastSeenAtMs`) para mostrar «última vista há X» e reconectar com `Last-Event-ID` sem perder coerência nem vazar timers após `stop()`.

## 2. Decisões Arquitecturais

1. **Loja declarativa em KV `harness:nodes:v1` (`src/server/nodes-store.ts`):**
   - Zero hosts hardcoded e zero campos de credenciais/tokens no esquema (`z.strictObject`).
   - Controlo de concorrência optimista por `expectedRevision` (`NodesRevisionConflictError`) e fila serializada de escrita por instância `KvLike`.
   - Leitura fail-closed (`parseStoredNodesConfig`): se o registo em KV estiver corrompido ou contiver uma origem inválida, recusa com `NodesStoreInvalidError` em vez de normalizar silenciosamente.

2. **Validação de origem estritamente fail-closed (`validarOrigem`):**
   - Aceita **apenas** esquema `http://` (recusa `https:`, `file:`, `ws:`, etc.).
   - Recusa credenciais na autoridade (`@`), query strings (`?`), fragmentos (`#`), caminhos não-raiz, espaços e caracteres de controlo.
   - Aceita **apenas** endereços literais de rede privada (RFC 1918, loopback IPv4/IPv6, RFC 6598, ULA IPv6 `fc00::/7`) e `localhost` exacto.
   - Recusa nomes DNS arbitrários (evitando DNS rebinding), IPs públicos, endereços link-local/IMDS, unspecified, multicast, IPv4-mapped IPv6 (`::ffff:`) e formas ofuscadas (octal, hexadecimal, inteiro ou abreviado).
   - A validação corre na escrita em KV, na leitura de KV e novamente como defesa em profundidade imediatamente antes de cada pedido `fetch` no conector.

3. **Conector SSE com lista fechada e sem tokens (`src/server/nodes-conector.ts`):**
   - Liga-se exclusivamente por `GET <origem>/api/ao-vivo/nos` com `Accept: text/event-stream`, `redirect: "error"` (impedindo redireccionamentos HTTP 3xx para destinos externos) e `AbortController` por nó.
   - Nunca envia cabeçalhos `Authorization` ou `Cookie`.
   - `normalizar(frame)` aplica `z.strictObject` ao envelope e a `jobAtual`, limitando cada frame a `4 KiB` (`MAX_SSE_FRAME_BYTES`). Qualquer campo desconhecido ou violação de intervalo descarta o frame (`null`), incrementa `droppedFrames` e nunca sobrescreve o último snapshot válido nem publica no canal realtime.
   - Publica actualizações normalizadas em `bb.realtime.publish("harness-nodes", ...)` sem alterações no core do BB.
   - Em corte de ligação, preserva `snapshot` e `lastSeenAtMs`, transita para `disconnected` e reconecta com backoff exponencial limitado enviando `Last-Event-ID`.

4. **Superfície RPC (`src/server/nodes-rpc.ts`):**
   - Expõe `nodesRpcContract` (`nodes_status`, `nodes_config_get`, `nodes_config_upsert`) pronto a integrar em `defineRpcContract` e `createNodesRpcHandlers`, reconciliando o conector SSE imediatamente após cada `nodes_config_upsert` válido.

## 3. Alternativas Consideradas e Refutação

- **Permitir `https://` ou nomes DNS internos em `validarOrigem`:** recusado — sem resolução DNS controlada e pinning de IP, nomes DNS permitem DNS rebinding para endereços públicos ou metadados cloud; o contrato da rede privada de observabilidade exige `http` em rede privada sem credenciais.
- **Remover campos desconhecidos (`strip`) em vez de descartar o frame SSE:** recusado — o contrato F2 exige lista fechada fail-closed (`normalizar(frame)` descarta frames com campos desconhecidos) para detectar desvios de emissor e impedir propagação silenciosa.
- **Permitir `redirect: "follow"` no cliente SSE:** recusado — um nó comprometido poderia devolver `302` para um endereço público ou serviço de metadados, contornando `validarOrigem`.
- **Guardar tokens por nó em `harness:nodes:v1`:** recusado — viola a restrição global de zero tokens na configuração de nós e alarga a superfície de exposição em KV.

## 4. Reversão

- Limpar a lista de nós via `nodes_config_upsert` com `nodes: []` desliga imediatamente todos os clientes SSE activos sem migração destrutiva.
- Remover os três módulos e a ligação RPC na Onda 2 devolve o plugin ao estado anterior sem impacto nas restantes chaves KV.
