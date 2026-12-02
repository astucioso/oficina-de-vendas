# DURVEX — Central Online de Etiquetas

Aplicação hospedada em Cloudflare Workers, com fila e PDFs privados no D1.

- Administração: https://durvex-etiquetas.kanekihugo546476.workers.dev/
- Impressão: https://durvex-etiquetas.kanekihugo546476.workers.dev/imprimir/

O administrador envia um PDF por vez pelo navegador. O novo PDF substitui o
arquivo atual; somente um arquivo fica disponível para o operador. O operador
conecta o computador com um código de uso único e imprime ou reimprime esse
arquivo. Os dados ficam no servidor; a operação não usa pasta compartilhada
nem servidor no computador.
As telas consultam novas informações a cada 30 segundos enquanto estão abertas.

Para abrir a tela automaticamente no computador da DURVEX, crie um atalho para
o endereço da tela de impressão na pasta aberta por `shell:startup`. A configuração
opcional disponível em `/Configurar-atalho-impressao.ps1` cria o atalho ETIQUETAS OSMIR
na área de trabalho e na pasta Inicializar do usuário. Isso é feito uma vez
nesse computador; a tela abre depois de entrar no Windows. A preparação não
imprime, não modifica o driver e não configura entrada automática na conta.

## Manutenção do código

Use Node.js 24 ou mais recente. A operação da DURVEX usa somente o site;
os comandos abaixo são para desenvolvimento e publicação.

```sh
npm install --ignore-scripts
npm test
npm run build
npm run check
npx wrangler login
npm run migrate
npm run deploy
```

A configuração em `cloud/wrangler.jsonc` aponta para a conta e o D1 da aplicação
existente. Preserve esses identificadores nas atualizações. O deploy não exige
apagar a base. Segredos são cadastrados no Worker e nunca entram no GitHub.

O primeiro acesso usa um link privado de uso único para criar a senha. Os
detalhes da API, autenticação e limites estão em [cloud/README.md](cloud/README.md).
A preparação da impressora está em [tools/CLOUD-DEPLOYMENT.md](tools/CLOUD-DEPLOYMENT.md).

## Dados e impressão

Os PDFs devem estar prontos em 100 × 150 mm. O servidor mantém os bytes originais,
valida o tamanho das páginas e usa SHA-256 para conferir os downloads. Uma trava
no D1 impede duas solicitações de impressão simultâneas da mesma fila.

O navegador registra uma impressão solicitada. A equipe confere fisicamente a
saída das etiquetas e a postagem dos pacotes. O arquivo atual permanece visível
com a data de postagem e permite novas cópias pelo botão REIMPRIMIR até ser
substituído por outro PDF. Não há limite de repetições manuais. Cada repetição
cria uma tentativa nova no histórico.

O envio é validado antes da substituição. A gravação do novo PDF, a troca do
arquivo atual e a remoção da cópia PDF anterior ocorrem na mesma transação;
uma falha preserva o arquivo anterior. O histórico de metadados e tentativas
permanece privado. Cada PDF pode ter até 20 MiB; a quota total é de 300 MiB.
Não apague dados reais para executar testes de manutenção.

O fluxo de API foi verificado por HTTPS com um PDF sintético de mais de 3 MiB,
armazenamento em sete partes, pareamento, sessão, concorrência e integridade.
Essa verificação não substitui o teste físico na impressora de destino.
