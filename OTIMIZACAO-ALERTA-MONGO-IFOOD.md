# Otimização do alerta MongoDB Atlas — iFood

O Performance Advisor e os registros de 26/12/2026 apontaram quatro padrões em `deliveryDB.delivery_entity`:

| Consulta | Documentos examinados por execução observada |
|---|---:|
| Pedido + merchant iFood | 292.641 (COLLSCAN) |
| Pedido + ativo | 291.109 (índice isActive) |
| Conciliação histórica terminal | 38.838 |
| Estorno pendente | 3.595 |

As consultas observadas retornaram zero resultados. O alerta analisa a relação entre documentos examinados e retornados; o valor não representa indisponibilidade ou perda de dados.

## Implementação

- Quatro índices de desempenho não únicos, seguindo os padrões recomendados pelo Atlas. Os índices de conciliação e estorno são parciais, pois os filtros correspondentes já estão presentes nas consultas.
- O índice único legado de pedido/merchant é preservado; nenhuma remoção, deduplicação ou migração destrutiva.
- A criação dos novos índices ocorre sequencialmente em segundo plano após a inicialização dos índices existentes, evitando bloquear o boot por uma construção demorada. O código registra cada sucesso/falha; uma falha não impede os demais índices.
- Nenhum filtro, intervalo de sincronização, gatilho de webhook, status, regra de cidade, crédito, código de entrega ou fluxo financeiro foi alterado.

## Deploy e verificação

1. Fazer deploy apenas após revisão e preferencialmente em horário de menor movimento: a construção de índices consome CPU, I/O e disco no cluster M10.
2. Acompanhar os logs Heroku até os quatro nomes no arquivo `src/delivery/ifood-performance-indexes.ts` estarem garantidos. Não repetir a criação manual sem conferir os índices existentes.
3. Em Atlas, verificar que os quatro índices estão prontos em `deliveryDB.delivery_entity`. Caso apareça erro de criação, conferir as permissões de criação de índices ou conflito de nome/opções.
4. Avaliar planos de execução no Atlas com filtros representativos (sem alterar dados); comparar `totalDocsExamined`, `nReturned` e latência. Monitorar CPU, I/O, e Query Targeting após o deploy. Não elevar/ocultar o limiar do alerta.
5. Confirmar funcionamento normal dos fluxos iFood/Menu Flow, verificações de entregas, cancelamentos e estornos.
6. Se necessário, reverter o release do backend. Os quatro índices não únicos permanecem no banco mesmo após rollback do código; só decidir sobre remoção depois de avaliar uso e impacto no Atlas.

A melhoria real e o encerramento do alerta precisam ser confirmados após a criação efetiva dos índices.
