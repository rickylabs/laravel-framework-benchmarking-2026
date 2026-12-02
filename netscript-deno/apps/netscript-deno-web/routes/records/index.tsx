import {
  Button,
  FilterForm,
  Input,
  PageHeader,
  Pagination,
  Select,
} from '@app/components/ui/mod.ts';
import { RecordTable } from '../(_components)/record-table.tsx';
import {
  scaffoldLocale,
  scaffoldPageHref,
  scaffoldRecordCount,
  type ScaffoldRecords,
  scaffoldStatuses,
} from '@app/lib/scaffold-contract.ts';
import { loadScaffoldRecords } from '@app/lib/scaffold-records.ts';
import { appRoutes } from '@app/router.ts';
import { definePage } from '@app/utils.ts';

function RecordsView(
  { records, locale }: { readonly records: ScaffoldRecords; readonly locale?: string },
) {
  const page = records.page ?? 1;
  return (
    <div class='workspace-page'>
      <PageHeader class='workspace-heading'>
        <PageHeader.Layout>
          <PageHeader.Main>
            <PageHeader.Intro>
              <h1>Records</h1>
              <p>Owners, amounts and status across your workspace.</p>
            </PageHeader.Intro>
          </PageHeader.Main>
          <PageHeader.Actions>
            <Button type='link' href={appRoutes.dashboard.href()} variant='outline'>
              Overview
            </Button>
            {false && (
              <Button type='link' href={appRoutes.serviceExample.href()}>Open service ↗</Button>
            )}
          </PageHeader.Actions>
        </PageHeader.Layout>
      </PageHeader>
      <section class='workspace-section'>
        <header class='workspace-section-heading'>
          <h2>
            All records{' '}
            {records.total !== undefined && <span class='workspace-count'>{records.total}</span>}
          </h2>
        </header>
        <FilterForm
          action={appRoutes.records.href()}
          method='get'
          f-client-nav={false}
          class='workspace-filters'
        >
          <FilterForm.Body>
            <label class='workspace-filter-search'>
              <span class='workspace-sr-only'>Search records</span>
              <Input
                type='search'
                name='search'
                value={records.query?.search ?? ''}
                placeholder='Search by reference, name or owner'
              />
            </label>
            <label>
              <span class='workspace-sr-only'>Status</span>
              <Select
                name='status'
                value={records.query?.status ?? ''}
                options={[
                  { value: '', label: 'All statuses' },
                  ...Object.entries(scaffoldStatuses).map(([value, status]) => ({
                    value,
                    label: status.label,
                  })),
                ]}
              />
            </label>
            <label>
              <span class='workspace-sr-only'>Sort by</span>
              <Select
                name='sortBy'
                value={records.query?.sortBy ?? 'createdAt'}
                options={[
                  { value: 'createdAt', label: 'Created date' },
                  { value: 'reference', label: 'Reference' },
                  { value: 'ownerName', label: 'Owner' },
                  { value: 'status', label: 'Status' },
                  { value: 'amount', label: 'Amount' },
                ]}
              />
            </label>
            <label>
              <span class='workspace-sr-only'>Sort direction</span>
              <Select
                name='sortOrder'
                value={records.query?.sortOrder ?? 'desc'}
                options={[{ value: 'desc', label: 'Descending' }, {
                  value: 'asc',
                  label: 'Ascending',
                }]}
              />
            </label>
            <FilterForm.Actions>
              <Button type='submit' variant='outline'>Apply filters</Button>
              {(records.query?.search || records.query?.status) && (
                <Button type='link' variant='ghost' href={appRoutes.records.href()}>Reset</Button>
              )}
            </FilterForm.Actions>
          </FilterForm.Body>
        </FilterForm>
        <RecordTable key={JSON.stringify(records.query) + page} records={records} locale={locale} />
      </section>
      {records.page !== undefined && (
        <Pagination class='workspace-record-pagination' role='navigation' aria-label='Record pages'>
          <Pagination.Meta>
            {!records.rows.length
              ? `No records on this page${
                records.total ? ` · ${scaffoldRecordCount(records.total, locale)} in total` : ''
              }`
              : records.total
              ? `Showing ${
                (page - 1) * (records.pageSize ?? records.rows.length) +
                (records.rows.length ? 1 : 0)
              }–${
                (page - 1) * (records.pageSize ?? records.rows.length) + records.rows.length
              } of ${scaffoldRecordCount(records.total, locale)}`
              : '0 records'}
          </Pagination.Meta>
          <Pagination.Actions>
            {page > 1
              ? (
                <Button
                  type='link'
                  variant='outline'
                  href={scaffoldPageHref(appRoutes.records.href(), records, page - 1)}
                >
                  Previous
                </Button>
              )
              : <Button disabled variant='outline'>Previous</Button>}
            <span aria-current='page'>Page {page}</span>
            {records.hasNext
              ? (
                <Button
                  type='link'
                  variant='outline'
                  href={scaffoldPageHref(appRoutes.records.href(), records, page + 1)}
                >
                  Next
                </Button>
              )
              : <Button disabled variant='outline'>Next</Button>}
          </Pagination.Actions>
        </Pagination>
      )}
    </div>
  );
}
export const recordsPage = definePage().withRoute(appRoutes.records)
  .withMeta(() => ({ title: 'netscript-deno — Records' }))
  .withLayer('records', RecordsView, {
    loader: async (ctx) => ({
      records: await loadScaffoldRecords(ctx.req),
      locale: scaffoldLocale(ctx.req),
    }),
  })
  .withLayout((slots) => slots.records())
  .withHandler('GET', async (ctx) => {
    const accept = ctx.req.headers.get('accept') ?? '';
    if (accept.includes('application/json') && !accept.includes('text/html')) {
      const records = await loadScaffoldRecords(ctx.req);
      return Response.json({
        state: records.state,
        rows: records.rows.slice(0, 5),
        total: records.total,
        message: records.message,
      }, { headers: { 'cache-control': 'private, no-store', vary: 'Accept' } });
    }
    return { data: {} };
  }).build();
export const { handler, default: page } = recordsPage;
export { page as default };
