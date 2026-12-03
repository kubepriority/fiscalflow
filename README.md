<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.png">
    <img alt="FiscalFlow" src="docs/brand/logo-light.png" width="520">
  </picture>
</p>

<h3 align="center">Open Source Financial & Tax Management</h3>

**Suas finanças. Seus impostos. Seu controle.**

Plataforma open source e self-hosted de gestão financeira e automação fiscal para empresas brasileiras, com integração à NFS-e Nacional, Simples Nacional e SERPRO Integra Contador.

---

## Contas & Recebimentos

Financeiro simples e auto-hospedado para pequenas empresas brasileiras: contas a pagar e a receber,
clientes, **NFS-e Padrão Nacional** (emissão, agendamento, cancelamento, PDF), **impostos do Simples
Nacional** (DAS com alíquota calculada, pró-labore, guias atrasadas) e integração com a **Receita
Federal** (SERPRO Integra Contador).

- Sem dependências npm: Node 24 puro (`node:sqlite`, `node:crypto`, `node:https`).
- Um arquivo de front-end (`public/index.html`), modo claro e escuro, funciona no celular.
- Dados em SQLite, num volume Docker.
- **Uma instalação por empresa**: cada empresa sobe a sua cópia, com o seu certificado e a sua senha.
  O nome no topo vem de `COMPANY_NAME` ou do certificado.

> **Aviso.** Este projeto ajuda a organizar as finanças e as obrigações da empresa. Ele **não substitui
> um contador** e não é parecer fiscal. Alíquotas, tabelas e regras mudam: confira os valores antes de
> pagar ou declarar. O valor que vale é sempre o da guia oficial. Licença MIT, sem garantia.

## Funcionalidades

| Área | O que faz |
|---|---|
| Contas a pagar / Recebimentos | Itens únicos, mensais e parcelados; marcar pago/recebido; atrasados; saldo do mês; categorias |
| Clientes | Cadastro com busca de CNPJ (preenche endereço); notas e faturamento por cliente |
| Notas fiscais | Emissão NFS-e Padrão Nacional (Sefin) a partir de um recebimento; emissão automática no dia escolhido; cancelamento (evento e101101); PDF DANFSe v2.0 com QR code gerado localmente; XML |
| Notas do portal | Importa sozinha (a cada 6 h ou no botão) as notas que a empresa emitiu fora do app (Emissor Nacional) e os cancelamentos, pela distribuição do ADN (gratuita) |
| Impostos | DAS de cada competência com alíquota efetiva calculada (receita 12 meses + anexo / Fator R); guia de INSS/IRRF do pró-labore; DARF, FGTS e outras guias manuais; código de barras, PDF, pagamento, atrasados |
| Receita (opcional) | Gera o DAS oficial (com multa e juros), confere declarações e pagamentos e baixa o relatório de situação fiscal, via SERPRO Integra Contador |

## Começo rápido (Docker)

```bash
git clone <este-repositorio> contas && cd contas
cp .env.example .env          # defina APP_PASSWORD (e COMPANY_NAME, se quiser)
docker compose up -d --build
# abra http://localhost:3000
```

Só com isso você já tem contas a pagar, recebimentos, clientes e impostos (com faturamento informado à
mão). NFS-e, importação de notas e Receita precisam do certificado (abaixo).

Os dados ficam no volume `contas-a-pagar-data` e sobrevivem a restart e rebuild. Só
`docker compose down -v` apaga o volume.

### Sem Docker

```bash
APP_PASSWORD=suasenha npm start      # Node 24+
# NFS-e: NFSE_CERT_PATH=/caminho/cert.pfx NFSE_CERT_PASSWORD=... APP_PASSWORD=... npm start
```

Banco em `data/contas.db` (ou em `DATA_DIR`).

## Certificado A1 (NFS-e, notas do portal, Receita)

1. No `.env`: `NFSE_CERT_FILE` (caminho do `.pfx` no seu computador) e `NFSE_CERT_PASSWORD`.
2. Descomente `COMPOSE_FILE=docker-compose.yml:docker-compose.nfse.yml` (Windows fora do WSL: `;` no lugar de `:`).
   Isso monta o certificado **somente leitura** em `/certs/certificado.pfx`.
3. `docker compose up -d --build`. O log mostra `NFS-e ativa: <EMPRESA> (<CNPJ>)` quando o certificado abre.

O certificado nunca é copiado para a imagem nem para o banco. Não coloque o `.pfx` dentro da pasta do projeto.

## NFS-e Padrão Nacional

1. Preencha no `.env` os dados fixos do serviço: município (IBGE), código de tributação nacional,
   NBS, regime do Simples etc. (veja `.env.example`; os códigos são os mesmos que você usa no Emissor Nacional).
2. **Clientes**: cadastre o tomador ("Buscar CNPJ" preenche o endereço). No recebimento, escolha o cliente.
3. Na linha do mês, **Emitir NF**. Ou, no recebimento, "Emitir NF automaticamente: todo dia N".

Regras importantes:

- Notas emitidas fora do app são ligadas ao recebimento do mesmo cliente no mês: o app não deixa emitir de novo, e o agendador também não emite se já existe nota do cliente no mês.
- `NFSE_AMBIENTE=2` emite em **produção restrita** (teste, sem validade). Só troque para `1` depois de conferir as notas de teste.
- A numeração da DPS é do app (série `NFSE_SERIE`, padrão 1; o Emissor Web usa 70000). O número da nota vem do sistema nacional. Em teste a DPS começa em 100; `NFSE_NDPS_INICIAL` sobrepõe.
- Emissão automática: só o **mês corrente**, e só se o mês não tem nenhuma nota (emitida, pendente, rejeitada ou cancelada). Casos estranhos ficam para você resolver.
- PDF: tenta o DANFSe oficial do ADN; se o serviço do governo estiver fora, gera localmente (`danfse.js`, `qr.js`) no layout oficial v2.0, com QR code de consulta. Notas de teste saem com a marca "SEM VALIDADE JURÍDICA", canceladas com "CANCELADA".
- Leiaute RTC (reforma tributária, NT 009): já usado em teste; em produção ative com `NFSE_LAYOUT_RTC=1` quando o governo virar.
- Notas do portal: as notas emitidas pela empresa no Emissor Nacional (web/app) entram com a etiqueta **portal** e contam no faturamento. Notas recebidas de fornecedores são ignoradas.

## Impostos (Simples Nacional)

Menu **Impostos** > **Configurar**:

- **Acompanhar DAS desde**: primeira competência controlada (um DAS por mês aparece sozinho; vence dia 20 do mês seguinte).
- **Anexo do Simples**: III, IV, V ou **III ou V pelo Fator R** (atividades como desenvolvimento de software).
  A alíquota efetiva de cada mês é calculada com a receita dos 12 meses anteriores (notas de produção
  emitidas no app ou importadas do portal) e as tabelas da LC 123. No modo Fator R: pró-labore dos 12 meses
  anteriores ÷ receita ≥ 28% usa o Anexo III; abaixo, o Anexo V.
- **Pró-labore**: valor mensal e mês de início. O app cria a guia mensal de INSS (11% até o teto) + IRRF
  (DCTFWeb, vence dia 20, antecipado para dia útil). Marque "já contribuo no teto do INSS em outro emprego"
  se for o caso.

Limitações conhecidas (marcadas no código como `shortcut:`):

- Tabelas de 2026 (teto do INSS, IR com a redução da Lei 15.270/2025). Atualize em janeiro (`server.js`, `INSS_TETO` e `prolaboreTaxes`).
- Feriados bancários não são considerados nos vencimentos; vale a data da guia.
- Histórico do pró-labore = valor atual × meses desde o início (mudar o valor reescreve o passado no cálculo do Fator R).
- Anexo IV: a CPP (INSS patronal) é paga fora do DAS e não é estimada.
- Receitas que não viram NFS-e (exportação, notas de outro município) precisam ser informadas no DAS à mão.

## Receita Federal (SERPRO Integra Contador)

Opcional e **pago por consulta** ao SERPRO.

1. Contrate o Integra Contador na Loja SERPRO com o e-CNPJ da empresa.
2. Área do Cliente > **Chaves de Acesso**: copie Consumer Key e Consumer Secret para o `.env`
   (`SERPRO_CONSUMER_KEY`, `SERPRO_CONSUMER_SECRET`). Nunca as cole em chat, issue ou commit.
3. Com o certificado configurado, `docker compose up -d`. O log mostra `Integra Contador ativo`.

A página Impostos ganha:

- **Declarar** (PGDAS-D, `TRANSDECLARACAO11`): a Receita primeiro só calcula (nada é enviado) e o app mostra
  faturamento e imposto por tributo. Você marca "conferi" e envia; o envio só passa se o cálculo da Receita for
  idêntico ao que você viu. Em seguida a guia é gerada sozinha. Meses sem faturamento vão "sem movimento".
  A Receita exige a ordem dos meses, então o botão aparece só no mês pendente mais antigo. Entrega fora do prazo
  gera a multa (MAED) como uma guia separada. Retificadora é automática se o mês já tinha declaração.
  Atividade usada: 11 (fator "r", ISS do próprio município, sem retenção) ou 14/17 para Anexo III/IV fixos.
- **Pagar débito antigo** (`GERARDASCOBRANCA17`): guia de um débito do Simples já em cobrança (ex.: DAS pago a menos).
- **Gerar guia (Receita)** no DAS (PGDASD `GERARDAS12`): valor com multa e juros, vencimento, "pagar até", número, linha digitável e PDF oficial. A declaração (PGDAS-D) do mês precisa estar entregue.
- **Conferir na Receita** (`CONSDECLARACAO13`): declarada / DAS pago por competência; marca como pago o que a Receita confirma.
- **Situação fiscal (PDF)** (SITFIS): relatório de pendências na Receita e na PGFN.
- **Mensagens da Receita** (Caixa Postal do e-CAC, `MSGCONTRIBUINTE61`/`MSGDETALHAMENTO62`): lista as mensagens;
  abrir uma mensagem nova conta como **ciência** (como no e-CAC), por isso o app pede confirmação. Uma vez por dia o
  app verifica se há mensagem nova (`INNOVAMSG63`, uma chamada cobrada; `SERPRO_CHECK_MSGS=0` desliga) e mostra um aviso.

### DEFIS (declaração anual)

Em **Pendências**, de 1º de janeiro até 31 de março aparece o passo **Entregar a DEFIS** do ano anterior
(antes disso ele fica em "Em breve"). O app já sabe o faturamento (notas fiscais) e os impostos pagos; você
informa o CPF e a participação dos sócios (uma vez) e os saldos da conta da empresa em 01/01 e 31/12.
**Ver resumo** mostra o lucro retirado (saldo inicial + receita − despesas − saldo final), quanto é isento
(limite sem contabilidade: 32% da receita menos o IRPJ do DAS) e o excedente tributável. A entrega
(`TRANSDECLARACAO141`) só acontece depois da confirmação; o recibo fica salvo. O app consulta uma vez por dia
quais DEFIS já constam na Receita (`CONSDECLARACAO142`). A Receita exige o PGDAS-D de todos os meses do ano antes.

### eSocial e DCTFWeb sem movimento

Empresa sem funcionários e sem pró-labore precisa informar ao eSocial, todo mês, que não teve movimento.
Em **Impostos**, o aviso "eSocial e DCTFWeb" tem o botão **Declarar sem movimento**: informe o mês de abertura
da empresa (ou o mais antigo da lista de DCTFWeb do relatório "Situação fiscal") e o app envia, direto ao
webservice gratuito do eSocial com o certificado:

- `S-1000` (cadastro da empresa, uma vez; classificação 01 = Simples com CPP no DAS);
- um `S-1299` por mês, com `transDCTFWeb=S`, que faz a Receita gerar e entregar a DCTFWeb sem movimento.

Os meses a partir do início do pró-labore ficam de fora (esses têm movimento). Meses já fechados e cadastro já
existente contam como feitos. `ESOCIAL_AMBIENTE=2` envia para a produção restrita (testes).

A empresa chama por si mesma (contratante = autor = contribuinte), sem procuração. Cada botão pede
confirmação antes da chamada. `SERPRO_TRIAL=1` usa o ambiente de demonstração (dados fictícios, sem custo).

## Backup

- Automático: uma cópia por dia em `DATA_DIR/backups` (no Docker, dentro do volume), mantém os últimos
  `BACKUP_KEEP` dias (padrão 14). `BACKUP_DIR` aponta para outra pasta (outro disco, pasta sincronizada).
- **Baixar backup** (menu lateral): baixa uma cópia completa na hora. Guarde fora deste computador.
- Restaurar: pare o app e troque `contas.db` pela cópia.

## Variáveis de ambiente

| Variável | Padrão | Uso |
|---|---|---|
| `APP_PASSWORD` | (obrigatória) | senha de acesso |
| `COMPANY_NAME` | titular do certificado | nome no topo e na aba |
| `PORT` | 3000 | porta HTTP |
| `DATA_DIR` | `./data` | pasta do SQLite (no Docker: `/data`) |
| `SESSION_SECRET` | gerado em `DATA_DIR/session.secret` | assina o cookie de sessão |
| `COOKIE_SECURE` | `false` | `true` atrás de HTTPS |
| `NFSE_CERT_FILE` / `NFSE_CERT_PATH` | — | certificado A1 (`FILE` no host para o Docker; `PATH` dentro do processo) |
| `NFSE_CERT_PASSWORD` | — | senha do `.pfx` |
| `NFSE_AMBIENTE` | 2 | 1 produção, 2 teste |
| `NFSE_*` | veja `.env.example` | dados fixos da nota |
| `SERPRO_CONSUMER_KEY` / `SECRET` | — | Integra Contador |
| `SERPRO_TRIAL` | — | `1` = demonstração |
| `SERPRO_CHECK_MSGS` | — | `0` = não verificar a Caixa Postal todo dia |
| `ESOCIAL_AMBIENTE` | 1 | 1 produção, 2 produção restrita (testes) |
| `BACKUP_DIR` / `BACKUP_KEEP` | `DATA_DIR/backups` / 14 | backup diário automático |

Os dados da nota fiscal (`NFSE_*`, exceto certificado e senha) também podem ser configurados em
**Notas fiscais > Configurar**: estado e município (lista do IBGE), código do serviço, situação no Simples,
regime especial etc. O que for salvo no painel vale no lugar do `.env`, sem reiniciar.

## Segurança

- Exponha na internet só atrás de HTTPS (proxy reverso) e com `COOKIE_SECURE=true`. Use uma senha forte.
- `.env`, certificados, bancos e backups estão no `.gitignore` e no `.dockerignore`. Confira antes do primeiro push.
- O certificado é montado só leitura e fica na memória do processo; nada dele vai para o banco.
- Faça backup do volume antes de atualizar:

```bash
docker run --rm -v contas-a-pagar-data:/data -v "$PWD":/backup alpine \
  sh -c 'cp /data/contas.db /backup/contas-$(date +%F).db'
```

## Desenvolvimento

```bash
npm run dev     # recarrega ao salvar
npm test        # DPS/assinatura, cancelamento, DANFSe, QR code e montagem do PGDAS-D
```

| Arquivo | Conteúdo |
|---|---|
| `server.js` | HTTP, SQLite (migrações automáticas), rotas, agendador, impostos |
| `nfse.js` | certificado, DPS, assinatura XMLDSig, Sefin/ADN (emissão, cancelamento, distribuição) |
| `danfse.js`, `danfse-logo.js`, `qr.js` | PDF DANFSe v2.0 e QR code, sem dependências |
| `serpro.js` | cliente Integra Contador (OAuth2 + mTLS) |
| `public/index.html` | toda a interface |

Contribuições são bem-vindas: abra uma issue descrevendo o caso (sem dados reais de empresas, chaves ou certificados).

## Licença

[MIT](LICENSE)
