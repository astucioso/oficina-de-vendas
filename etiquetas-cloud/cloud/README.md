# DURVEX Etiquetas — hospedagem online

O Worker serve o site e a API na mesma origem HTTPS. O banco Cloudflare D1 guarda a fila, sessões e os PDFs privados em partes de 512 KiB. Nenhum PDF de cliente entra nos arquivos públicos do site ou do GitHub. O sistema não depende de um processo, pasta ou sincronizador no computador.

## Publicação

1. Prepare os arquivos estáticos finais e informe o diretório em `assets.directory` no `wrangler.jsonc`.
2. Crie o D1 `durvex-etiquetas` e informe o identificador real na configuração.
3. Execute `wrangler d1 execute durvex-etiquetas --remote --file=schema.sql`.
4. Defina um `SETUP_TOKEN` aleatório de 32 bytes pelo comando `wrangler secret put SETUP_TOKEN`. O valor não deve entrar no código ou em variáveis públicas do build.
5. Execute `wrangler deploy`.
6. Entregue apenas ao responsável o endereço HTTPS com `/#configurar=TOKEN`. O navegador remove o fragmento da barra e envia o token somente na primeira configuração da senha. A criação é única e atômica no D1.

O responsável cria uma senha de 12 a 256 caracteres no próprio site. O servidor guarda somente PBKDF2-SHA256 com 100.000 iterações, salt de 32 bytes e resultado de 32 bytes. `ADMIN_PASSWORD`, quando presente como segredo do Worker, é um acesso temporário alternativo para manutenção/QA antes da primeira configuração. Ele deve ser removido depois do QA; não é necessário para o funcionamento com a senha salva no D1.

## Operação e estados

- Sessão da administração: cookie HttpOnly/Secure/SameSite=Strict, expiração em 8 horas.
- Estação de impressão: código de seis números, uso único, expiração em 5 minutos. Depois do pareamento, cookie HttpOnly com validade de 180 dias. Conectar outro computador exige confirmação na administração e revoga as sessões anteriores de operador.
- O operador vê a fila e imprime, mas não envia PDFs, cancela nem libera reimpressão. O responsável realiza essas ações na administração.
- Uma solicitação ativa por fila é garantida por índice único no banco. O lote inteiro é reservado em uma transação antes dos downloads para impressão.
- `print_requested` significa apenas solicitação ao navegador. O site não confirma saída de papel nem postagem física.
- Solicitação abandonada por cinco minutos passa a `uncertain`. Não há repetição automática. A administração deve conferir o papel antes de criar outra tentativa.
- Os PDFs mantêm os bytes originais; todos os uploads e downloads são conferidos por SHA-256. O leitor valida todas as páginas em 100 × 150 mm, sem escala e sem rotação.

## Limites e retenção

- Até 20 MiB por PDF, 500 páginas por arquivo e 300 MiB de PDFs privados no banco.
- Cada preparação aceita até 20 arquivos, 500 páginas e 40 MiB somados. Para vários pedidos, exporte um PDF do lote no marketplace.
- O prazo informado é a data limite de postagem. Todo arquivo pendente fica disponível para imprimir imediatamente, inclusive quando o prazo é amanhã ou em outro dia futuro. Assim os pedidos podem ser separados e embalados com antecedência.
- O cron remove as cópias PDF de arquivos `print_requested`, `cancelled` ou `failed` depois de 30 dias. O histórico de metadados continua disponível. Fontes `pending`, `printing` ou `uncertain` são preservadas.
- `PDF_RETENTION_DAYS` pode ajustar a retenção entre 7 e 365 dias. A administração pode arquivar um PDF finalizado antes disso por `POST /api/jobs/:id/archive` com `{ "confirmDelete": true }`.
- PDFLib valida documentos reais no Worker. PDFs grandes podem exigir mais CPU que a franquia gratuita de uma invocação; verifique a execução real no plano da conta. Os testes locais não medem a franquia do provedor.

## Verificação

`node --test worker.test.mjs` usa SQLite real em memória com adaptação para o contrato D1. Cobre autenticação, pareamento, bytes e deduplicação, geometria, trava concorrente, recuperação de tentativa, isolamento dos PDFs, rate limit, bootstrap único, falha de transação e arquivamento concorrente.

Esses testes não imprimem papel nem substituem uma verificação HTTPS após a publicação. O teste final deve confirmar os endpoints reais e uma etiqueta física na impressora de destino.
