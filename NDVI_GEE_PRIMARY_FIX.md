# NDVI Inteligente — GEE principal (03/12/2026)

## Evidência em produção

Serviço Render `fortsmart-cloud-api`, revisão `fbe3e824ae81`.
Logs de 03/12/2026, horário de Cuiabá:

- 12:10:23 e 12:12:03: pacotes GEE concluídos com `geeInvoked: true`,
  `finalStatus: done` e índices em `ANALYTICS_READY`.
- 12:12:26: job `62ee2d66-aee2-476a-a0ae-5286994ddf65` iniciado com cena
  `ac4ea76b-fd0b-419a-b08d-7ac4cfd98f14` (UUID) e data `2026-11-13`.
- 12:12:28: job falhou com `imagery_job_failed`; log antigo omite mensagem original.
- 12:12:30–49: geração simples da mesma cena usou `copernicus_dataspace`.
- Configuração registrada: `ndviProvider: copernicus`, `packageProvider: gee`.

O engine entregava qualquer `sceneId` a `gee.Image`, inclusive UUID, que não
identifica asset Sentinel do Earth Engine. Incompatibilidade reproduzida no
contrato; mensagem original desse job não pôde ser recuperada sem autenticação
da fazenda. Não atribuir ao incidente erro específico não registrado.

## Correção

UUIDs históricos são resolvidos em `COPERNICUS/S2_SR_HARMONIZED` somente na
data de aquisição e geometria recebidas, com menor nuvem, critério do catálogo
existente. Isso seleciona cena GEE equivalente para a data, sem afirmar identidade
de produto com UUID antigo. Sem cena, retorna `empty_scenes`; sem data válida,
retorna `invalid_image_date`. Não usa lookback nem composição nesse caminho.
Proveniência inclui `requestedSceneId`, `imageId` efetivo e `sceneResolution`.
Assets canônicos GEE permanecem intactos. Dados históricos não são migrados.

GEE pronto tem prioridade também em prévia rápida sem provider explícito.
Geração simples sem cena consulta catálogo GEE quando esse provider está ativo.
Mensagem de erro string do SDK é preservada no resultado autenticado do job;
logs públicos registram classificação, sem mensagem bruta ou URL assinada.

## Aplicação em produção

Publicar somente arquivos desta correção, preservando trabalho local anterior.
No serviço existente, mesclar (não substituir coleção de variáveis):

```text
NDVI_PROVIDER=gee
NDVI_PACKAGE_PROVIDER=gee
```

GEE já está habilitado e funcional no serviço. Preservar credenciais e demais
variáveis. Nova configuração só estará ativa após deploy; não confundir com save.
Não executar migração, alterar banco ou publicar mudanças locais não relacionadas.

Após deploy, conferir `/health` na revisão esperada, saúde GEE autenticada,
busca por talhão, geração da data 2026-11-13 e logs de conclusão com
`providerUsed: google_earth_engine`, incluindo resolução de UUID histórico.

## Verificação local

```powershell
node --test ndvi/gee/geeSceneIdentity.test.js ndvi/geePrimary.test.js ndvi/gee/geeFastMask.test.js ndvi/gee/geeFastPackagePlan.test.js ndvi/ndviImageryJobs.test.js ndvi/ndviProviderHealth.test.js ndvi/soilSamplingNdvi.generate.test.js
npm run test:ndvi
npx tsc --noEmit
```

Integração autenticada real e deploy devem ser registrados separadamente;
testes com mocks não validam credenciais nem resultado agronômico em produção.

Resultado local: 53 testes direcionados aprovados (incluindo 8 novos);
suíte `npm run test:ndvi`: 139 aprovados; `npx tsc --noEmit`: aprovado.
As duas seleções se sobrepõem; total de testes únicos executados: 147.
Nenhum deploy ou alteração de variável em produção executado nesta correção.

Publicação autorizada pelo usuário em 03/12/2026. Checkout limpo de fbe3e824: 137 testes existentes + 8 novos aprovados (145); npm run build aprovado. Alterações locais anteriores excluídas da publicação.
