# DURVEX — Central online de etiquetas

Este é o fluxo atual. O responsável envia os PDFs pelo site e o computador da
DURVEX recebe a fila pelo próprio site. Não há pasta compartilhada,
OneDrive, Google Drive, servidor local ou aplicativo de impressão para instalar.
O navegador e o driver já instalado da Knup fazem a impressão.

## Publicação

1. Configure o Worker em `cloud/wrangler.jsonc` com a conta e o banco D1
   corretos. Use `assets.directory: "./assets"`, relativo a esse arquivo.
2. Aplique `cloud/schema.sql` ao banco D1. As tabelas são privadas e não fazem
   parte dos assets públicos.
3. Cadastre `SETUP_TOKEN` como segredo do Worker com pelo menos 32 caracteres
   aleatórios. Ele serve apenas para a primeira definição da senha. Não o
   coloque em arquivos públicos, configuração JavaScript, commit ou logs.
4. Monte os assets com:

   ```powershell
   .\runtime\node.exe .\scripts\build-cloud-assets.mjs --origin https://HOST-DO-WORKER
   .\runtime\node.exe .\tools\check-pages-assets.mjs .\cloud\assets
   .\runtime\node.exe .\tools\check-cloud-release.mjs --origin https://HOST-DO-WORKER
   ```

5. Execute o deploy do Worker com a configuração de `cloud/`. Assets e API
   precisam ficar na mesma origem HTTPS, pois a autenticação usa cookie
   `HttpOnly`, `Secure` e `SameSite=Strict`.
6. Abra o endereço privado de configuração inicial e defina a senha no
   navegador. O banco guarda um hash PBKDF2 com sal próprio. A configuração é
   de uso único e não pode sobrescrever a senha existente.
7. Verifique `/api/health`, os arquivos estáticos, o acesso administrativo e
   o pareamento antes de enviar PDFs de pedidos reais.

O builder copia somente assets públicos para `cloud/assets`. PDFs de pedidos,
segredos, bancos, certificados, programas e arquivos ZIP não entram no deploy.
O arquivo `folder-store.js` pode continuar como dependência de compatibilidade;
o modo publicado é `DURVEX_CLOUD_MODE=true`, com transporte pela API.

## Preparação única no computador da DURVEX

1. Instale o driver correto da Knup e deixe a impressora com papel 100 × 150 mm.
2. Na central administrativa, gere o código de conexão. No computador da
   DURVEX, abra `/imprimir/` e digite os seis números. O código vence em
   cinco minutos e só pode ser utilizado uma vez.
3. Para imprimir com um único botão sem confirmar a janela do navegador,
   execute o helper opcional `Configurar-atalho-impressao.ps1`, baixado do próprio
   site. Ele cria o atalho `ETIQUETAS OSMIR` com um perfil separado do Chrome e
   o argumento `--kiosk-printing`. Não instala programas nem altera o driver.
4. Nesse computador, confirme a Knup como impressora padrão e o papel de
   100 × 150 mm. Faça o primeiro teste com uma etiqueta sintética, sem pedido.
5. Confirme fisicamente tamanho, orientação, ausência de cortes e leitura do
   código antes de iniciar o uso com vendas.

O acesso do operador é lembrado por cookie. Limpar os dados do navegador,
trocar de perfil ou vencer a sessão exige gerar outro código. Se houver um
computador já conectado, a central exige confirmar sua substituição.

## Uso diário

O responsável envia o PDF original de etiquetas 100 × 150 mm e informa o prazo.
Na DURVEX, basta abrir a tela de impressão e apertar **IMPRIMIR TUDO** uma
vez. A equipe confere as etiquetas que saíram, identifica os pacotes e faz a
postagem dentro do prazo informado no marketplace.

O sistema registra **impressão solicitada**, pois o navegador não consegue
comprovar a saída física do papel. Não há repetição automática de tentativas
que já começaram. Interrupções ficam como **incertas** após cinco minutos e
exigem conferência antes de solicitar outra tentativa.

Os arquivos continuam disponíveis com suas datas na tela de impressão da DURVEX. Para
obter outra cópia, use **REIMPRIMIR** no arquivo desejado. Não há limite de
reimpressões manuais: cada clique autorizado gera uma nova tentativa e mantém
o histórico das anteriores. Um arquivo encerrado não volta sozinho à fila de
**IMPRIMIR TUDO**. Mesmo se ele for recolocado como pendente pela administração,
o histórico de tentativa permanece e a madeireira usa **REIMPRIMIR** para pedir
outra cópia. O botão geral imprime somente arquivos sem tentativa anterior.

## Limites e manutenção

- PDFs: até 20 MB, de 1 a 500 páginas, todas em 100 × 150 mm na posição vertical.
  O sistema recusa A4 e não redimensiona etiquetas.
- Lote: até 20 arquivos, 40 MB e 500 páginas. Divida lotes maiores antes da
  impressão ou prepare um PDF com várias etiquetas dentro desses limites.
- Armazenamento privado: a API limita os PDFs mantidos a 300 MB. O administrador
  pode arquivar PDFs antigos fora da fila; o histórico permanece e o PDF
  arquivado deixa de estar disponível para reimpressão.
- Por padrão, o agendamento de manutenção não apaga PDFs por idade. Eles ficam
  disponíveis até arquivamento manual ou até uma política de retenção ser
  configurada expressamente em `PDF_RETENTION_DAYS`. Essa política opcional não
  apaga arquivos pendentes, em impressão ou incertos. O limite total de 300 MB
  continua valendo; arquive conscientemente os PDFs que não precisa manter.
- O plano Cloudflare e os limites reais de CPU, consultas e serialização devem
  ser conferidos durante a validação do deploy. Testes locais em SQLite não
  provam execução no runtime Cloudflare.

Referências primárias dos limites da hospedagem:

- https://developers.cloudflare.com/d1/platform/limits/
- https://developers.cloudflare.com/workers/platform/limits/

## Verificação realizada no desenvolvimento

`tools/check-cloud-api.mjs` executa o handler real contra SQLite em memória,
usando apenas uma etiqueta sintética. Confere autenticação, origem, permissões,
hash do PDF, duplicação, pareamento de uso único, claims concorrentes,
finalização idempotente, reimpressão manual explícita e vencimento de tentativa.
Também testa a concorrência na configuração inicial da senha.

Essa verificação não imprime, não acessa pedidos reais e não substitui o teste
físico da Knup nem a conferência do deploy na conta Cloudflare.
