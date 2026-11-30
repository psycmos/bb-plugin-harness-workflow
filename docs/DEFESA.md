# Segurança e portabilidade

A Guarda de Comandos trata entradas de agentes e operadores que podem causar
perda de ficheiros ou dados, alterações Git destrutivas, exposição de
credenciais ou execução remota insegura. A análise de texto cobre padrões
conhecidos e depende da via de execução que integra a guarda. Scripts,
expansões e executores externos podem introduzir efeitos que o texto inicial
não revela. As permissões do ambiente e a autorização do operador continuam
a controlar esses efeitos.

## Política de execução e auditoria

O modo inicial `advisory` emite avisos e conserva eventos de auditoria.
A mudança para `enforce` exige confirmação explícita na interface
integrada. Nas vias abrangidas, este modo bloqueia correspondências de
gravidade alta e crítica. Os avisos de gravidade média continuam disponíveis.
O operador pode voltar ao modo consultivo. O teste a seco avalia o comando
sem o executar.

O registo conserva a hora, a decisão, os identificadores das regras e uma
pré-visualização sanitizada de tamanho limitado. A sanitização mascara
formatos de credenciais conhecidos em cabeçalhos, URLs, argumentos e
atribuições. A cobertura depende dos formatos reconhecidos. Mantém
credenciais fora dos pedidos e das linhas de comando e usa as referências
seguras oferecidas pelo ambiente. Os eventos da guarda ficam no armazenamento
local do BB. O plugin envia zero telemetria externa.

## Isolamento sem forks

O motor e as skills são distribuídos com o plugin. A descoberta de modelos e a
consulta a integrações opcionais usam interfaces do BB. A indisponibilidade
dessas integrações conserva o modo autónomo. As worktrees isolam a edição por
tarefa e a revisão verifica os caminhos efectivamente alterados.

## Gate de distribuição

`npm run check:leaks` examina recursivamente nomes, conteúdo e destinos de
ligações simbólicas dentro da árvore, incluindo ficheiros não rastreados.
Ignora `node_modules`, `.git` e `dist`. Os diagnósticos indicam localização
e tipo de ocorrência, com valores omitidos. O processo termina com código 1
se houver correspondências ou se a leitura falhar.

Os testes verificam a própria árvore e uma árvore temporária com dados
sintéticos. O gate cobre os padrões definidos, sem validar se uma sequência
com o formato de credencial está activa. A revisão humana da lista de
ficheiros a publicar complementa a pesquisa de padrões.
