# DURVEX Etiquetas — hospedagem online

O Worker serve o site e a API na mesma origem HTTPS. O banco Cloudflare D1 guarda a fila, sessões e os PDFs privados em partes de 512 KiB. Nenhum PDF de cliente entra nos arquivos públicos do site ou do GitHub. O sistema não depende de um processo, pasta ou sincronizador no computador.

## Um arquivo atual

`GET /api/jobs` expõe somente o PDF atual para a administração e o operador. `settings.current_job_id` identifica esse arquivo; em bancos anteriores sem esse ponteiro, a leitura usa o registro não arquivado mais recente. A implantação pode inicializar o ponteiro com o mesmo identificador, sem mudar os bytes do arquivo.

Enviar outro PDF válido substitui o arquivo atual em uma única transação: grava o novo conteúdo, troca o ponteiro e só depois remove os chunks dos arquivos anteriores. Os metadados e o histórico das tentativas anteriores continuam privados no banco. Validação inválida, falha de gravação ou quota cheia desfazem toda a substituição e mantêm o PDF anterior disponível.

Enquanto uma impressão estiver em andamento, a substituição é bloqueada. Triggers no banco também fecham a corrida entre uma nova preparação e a troca do ponteiro. Uma tela desatualizada não imprime um identificador anterior: recebe `409` com `file_replaced` e deve recarregar o arquivo atual.

O mesmo hash do arquivo atual recebe `409`, mantendo a cópia existente. Reenviar o conteúdo de um arquivo anterior restaura o mesmo identificador e histórico com os chunks validados, nome, título e prazo do novo envio. Se já havia tentativas, `hasPrintHistory` permanece verdadeiro e a operação é apresentada como reimpressão.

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
- O operador vê os arquivos salvos e pode imprimir ou reimprimir manualmente o arquivo escolhido. O envio de PDFs, o cancelamento da fila e o arquivamento ficam na administração.
- Uma solicitação ativa por fila é garantida por índice único no banco. O lote inteiro é reservado em uma transação antes dos downloads para impressão.
- `print_requested` significa apenas solicitação ao navegador. O site não confirma saída de papel nem postagem física.
- Solicitação abandonada por cinco minutos passa a `uncertain`. Não há repetição automática. Depois de conferir o papel, o operador ou a administração pode escolher o arquivo e pedir outra impressão.
- `POST /api/print/prepare` com `{ "jobIds": ["ID_DO_ARQUIVO"], "reprint": true }` cria uma nova tentativa para uma seleção explícita de arquivos `print_requested`, `failed` ou `uncertain`; arquivos pendentes também podem fazer parte da seleção. Cada tentativa concluída é preservada no histórico. Arquivos cancelados, arquivados ou já em impressão ficam bloqueados.
- O botão principal continua preparando somente arquivos novos: a chamada sem `reprint:true` seleciona apenas `pending`. Reimpressão exige sempre uma lista explícita e não vazia, evitando repetição de todo o histórico por engano.
- `hasPrintHistory` é calculado pelo histórico persistido de tentativas, independentemente da situação atual ou da data da última solicitação. Um arquivo devolvido a `pending` pela administração mantém esse marcador, fica fora do botão de arquivos novos e exige `reprint:true`. Toda chamada manual cria um identificador de tentativa novo, inclusive nesses arquivos pendentes com histórico.
- Os PDFs mantêm os bytes originais; todos os uploads e downloads são conferidos por SHA-256. O leitor valida todas as páginas em 100 × 150 mm, sem escala e sem rotação.

## Limites e retenção

- Até 20 MiB por PDF, 500 páginas por arquivo e 300 MiB de PDFs privados no banco.
- Cada preparação aceita até 20 arquivos, 500 páginas e 40 MiB somados. Para vários pedidos, exporte um PDF do lote no marketplace.
- O prazo informado é a data limite de postagem. Todo arquivo pendente fica disponível para imprimir imediatamente, inclusive quando o prazo é amanhã ou em outro dia futuro. Assim os pedidos podem ser separados e embalados com antecedência.
- O arquivo atual não expira automaticamente por padrão e continua disponível para impressões manuais. A substituição por outro upload remove o conteúdo anterior, mantendo seus metadados e tentativas. Reimprimir o arquivo atual mantém os mesmos bytes e a data do upload; reenviar um arquivo anterior registra a data do novo envio. O limite de armazenamento privado é de 300 MiB.
- A limpeza automática de PDFs só é ativada quando `PDF_RETENTION_DAYS` recebe explicitamente um número positivo. Quando ativada, ela remove cópias de arquivos `print_requested`, `cancelled` ou `failed` após o prazo informado; fontes pendentes, em impressão ou incertas são preservadas. Ausência da variável ou valor zero desativa essa limpeza.
- A administração pode arquivar um PDF finalizado por `POST /api/jobs/:id/archive` com `{ "confirmDelete": true }`. Essa ação libera espaço e remove a disponibilidade daquele PDF para reimpressão, mantendo os metadados do histórico.
- PDFLib valida documentos reais no Worker. PDFs grandes podem exigir mais CPU que a franquia gratuita de uma invocação; verifique a execução real no plano da conta. Os testes locais não medem a franquia do provedor.

## Verificação

`node --test worker.test.mjs` usa SQLite real em memória com adaptação para o contrato D1. Cobre autenticação, pareamento, bytes e deduplicação, geometria, trava concorrente, recuperação de tentativa, isolamento dos PDFs, rate limit, bootstrap único, falha de transação e arquivamento concorrente.

Esses testes não imprimem papel nem substituem uma verificação HTTPS após a publicação. O teste final deve confirmar os endpoints reais e uma etiqueta física na impressora de destino.
