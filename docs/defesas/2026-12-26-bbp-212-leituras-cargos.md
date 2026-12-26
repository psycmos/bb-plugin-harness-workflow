# BBP-212 — Proveniência das fichas e dos parâmetros

As fichas, as ordens e os tectos lêem um commit da main do harness. Para cada ordem fixa, o hash e a data são os do último commit que tocou o ficheiro nessa versão. As intenções reutilizam o leitor validado da release instalada. A comparação de skills usa os ficheiros SKILL.md da release instalada e do pacote do plugin. Os dois identificadores ficam visíveis porque a main e a release podem avançar em momentos diferentes.

O orçamento de leitura de processos está em `src/server/cargo-provenance.json`. Os limites permitem ler a ordem do FirstMate e o inventário de textos sem deixar um processo Git ou o leitor de intenções a correr indefinidamente. Os RPC aceitam só null. Os caminhos vêm das fontes fixas e da árvore Git versionada, sem caminhos ou comandos enviados pelo cliente.

Carregar os ficheiros a partir da checkout misturaria alterações locais com versões publicadas. Copiar as definições para o armazenamento do plugin criaria uma segunda fonte. A caixa de saída HAR-1651 já trata a aplicação auditada, mas o contrato RPC trata ecrã, CLI e agentes como clientes indistintos. A publicação autorizada de uma alteração precisa de uma identidade verificável do dono.

Reversão pelo revert do lote e instalação da versão anterior do plugin. As leituras não criam estado persistente.
