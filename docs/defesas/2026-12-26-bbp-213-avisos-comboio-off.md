# BBP-213 · Fecho de avisos da porta desligada

A leitura de Atenção e do Resumo reconcilia avisos de recusa, guarda ou espera de CI. A prova vem de uma fila registada, no alvo configurado, com modo efectivo `off`, sem lotes nem PRs à espera e sem entrega ou fusão em curso. Uma recusa antiga sem projecto na chave só fecha se a fila ainda tiver o recibo dessa chave ou se o manifesto persistido desse comboio confirmar o projecto, o repositório, o ramo e o lote exactos. A nota de fecho identifica o projecto e o alvo.

O modo vem do limite definido pelo dono ou, se a fonte configurada for a árvore de trabalho, da configuração local validada. A leitura dispensa Git remoto e conserva avisos se a única indicação de modo desligado estiver numa referência remota por confirmar.

O motor verifica a fila sob o seu próprio lock e retira as chaves fechadas do registo de emissão. Assim, uma recusa nova depois de voltar a ligar a porta pode gerar outro aviso. Avisos de reconciliação pós-fusão e de entrega de notificações têm condições de fecho próprias. O histórico do aviso fica na Atenção.

Fechar por idade ou esconder o aviso só no ecrã deixaria o estado por resolver. Usar a avaliação normal da fila introduziria um caminho de execução através de uma leitura. A reconciliação não chama a avaliação nem consulta o remoto. Reverter o commit desliga esta reconciliação. Os fechos anteriores ficam visíveis no histórico.
