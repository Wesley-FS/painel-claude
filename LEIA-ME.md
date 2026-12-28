# Painel de consumo do Claude

Precisa do Node.js 18+ e do Claude Code logado na conta.

- **Abrir:** dois cliques em `iniciar.cmd`. O painel fica em http://localhost:4777.
- **Abrir junto com o Windows:** rode `iniciar-com-windows.cmd` uma vez. Para desfazer, apague "Painel Claude" na pasta `shell:startup`.
- **Outras máquinas:** copie a pasta (sem `dados`) e abra do mesmo jeito. Em Mac ou Linux, use `node server.js`.
- **Parar:** feche a janela minimizada "Painel Claude". Sem ela, os avisos também param.

Os percentuais são da conta inteira. O painel lê o `/usage` do Claude Code a cada minuto, sem gastar tokens, e só responde nesta máquina.

**GitHub Pages:** uma única máquina envia os números em até 2 minutos quando o uso muda (ou a cada 10, se nada mudou) para o branch `dados`, e a página publicada os mostra. Para ligar, preencha `publicar.repositorio` em `dados/config.json` e reinicie o painel. Para desligar, deixe vazio. Vão só percentuais e horários, mas ficam públicos.

Se uma versão antiga do Claude Code gastar tokens na leitura, ele para sozinho e avisa.
