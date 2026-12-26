import {
  AssistantForm,
  createDbConnectionRequestSchema,
  DB_DEFAULT_PORT,
  type DbConnectionDTO,
  DbTlsMode,
  DbType,
  dbTlsModeSchema,
  dbTypeSchema,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { ROUTE_IDS } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { Drawer } from '../../components/drawer.tsx';
import { EmptyState } from '../../components/empty-state.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { Panel } from '../../components/panel.tsx';
import { toast } from '../../components/toast.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { DATABASES_COPY as C } from '../../copy/databases.ts';
import { clearPendingForm, usePendingForm } from '../../state/ui.store.ts';
import { projectQuery } from '../projects/projects.queries.ts';
import styles from './databases.module.css';
import {
  dbCatalogsQuery,
  dbConnectionsQuery,
  dbSchemaQuery,
  useCreateDbConnection,
  useDeleteDbConnection,
  useTestDbConnection,
  useUpdateDbConnection,
} from './databases.queries.ts';
import { ProjectDatabases } from './project-databases.tsx';

/** Fields the assistant's `open_form` may prefill (15 §5): everything but the password. */
const prefillSchema = createDbConnectionRequestSchema.omit({ password: true }).partial();
type Prefill = ReturnType<typeof prefillSchema.parse>;

function requiresVerifiedTls(type: DbType): boolean {
  return type === DbType.Clickhouse || type === DbType.Oracle;
}

/**
 * Add or change a connection; the password goes to the credentials store and never comes back (06 §11). The
 * assistant may prefill the other fields; the user types the password.
 */
function ConnectionDialog({
  connection,
  prefill = {},
  onClose,
}: {
  connection: DbConnectionDTO | undefined;
  prefill?: Prefill;
  onClose: () => void;
}) {
  const initialType = prefill.type ?? connection?.type ?? DbType.Mysql;
  const rawTlsMode = prefill.tlsMode ?? connection?.tlsMode ?? DbTlsMode.Off;
  const [type, setType] = useState<DbType>(initialType);
  const [name, setName] = useState(prefill.name ?? connection?.name ?? '');
  const [host, setHost] = useState(prefill.host ?? connection?.host ?? '127.0.0.1');
  const [port, setPort] = useState(String(prefill.port ?? connection?.port ?? DB_DEFAULT_PORT[initialType]));
  const [database, setDatabase] = useState(prefill.database ?? connection?.database ?? '');
  const [username, setUsername] = useState(prefill.username ?? connection?.username ?? '');
  const [password, setPassword] = useState('');
  const [tlsMode, setTlsMode] = useState<DbTlsMode>(
    requiresVerifiedTls(initialType) && rawTlsMode === DbTlsMode.NoVerify ? DbTlsMode.Verify : rawTlsMode,
  );
  const create = useCreateDbConnection();
  const update = useUpdateDbConnection();
  const mutation = connection === undefined ? create : update;
  const portNumber = Number(port);
  const valid =
    [name, host, username].every((v) => v.trim() !== '') &&
    (type !== DbType.Oracle || database.trim() !== '') &&
    Number.isInteger(portNumber) &&
    portNumber > 0;
  /** A port still at the old type's default follows the new type; one the user typed stays. */
  const changeType = (next: DbType) => {
    if (port === String(DB_DEFAULT_PORT[type])) setPort(String(DB_DEFAULT_PORT[next]));
    if (requiresVerifiedTls(next) && tlsMode === DbTlsMode.NoVerify) setTlsMode(DbTlsMode.Verify);
    setType(next);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const fields = {
      name: name.trim(),
      type,
      host: host.trim(),
      port: portNumber,
      database: database.trim(),
      username: username.trim(),
      tlsMode,
    };
    const done = {
      onSuccess: () => {
        toast(C.saved);
        onClose();
      },
    };
    if (connection === undefined) create.mutate({ ...fields, password }, done);
    else update.mutate({ id: connection.id, ...fields, ...(password === '' ? {} : { password }) }, done);
  };
  const field = (id: string, label: string, input: React.ReactNode, hint?: string) => (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {input}
      {hint !== undefined && <span className="hint">{hint}</span>}
    </div>
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={connection === undefined ? C.addTitle : C.editTitle(connection.name)}
    >
      <form className="col" onSubmit={submit}>
        {field(
          'db-type',
          C.type,
          <select
            id="db-type"
            className="select"
            value={type}
            onChange={(e) => changeType(dbTypeSchema.parse(e.target.value))}
          >
            {dbTypeSchema.options.map((t) => (
              <option key={t} value={t}>
                {C.typeLabel[t]}
              </option>
            ))}
          </select>,
          C.typeHint[type],
        )}
        {field(
          'db-name',
          C.name,
          <input id="db-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />,
          C.nameHint,
        )}
        <div className={styles.hostRow}>
          {field(
            'db-host',
            C.host,
            <input id="db-host" className="input mono" value={host} onChange={(e) => setHost(e.target.value)} />,
          )}
          {field(
            'db-port',
            C.port,
            <input
              id="db-port"
              className="input mono"
              inputMode="numeric"
              value={port}
              onChange={(e) => setPort(e.target.value)}
            />,
          )}
        </div>
        {field(
          'db-database',
          type === DbType.Oracle ? C.oracleServiceName : C.database,
          <input
            id="db-database"
            className="input mono"
            value={database}
            placeholder={C.initialHint[type]}
            onChange={(e) => setDatabase(e.target.value)}
          />,
          type === DbType.Oracle ? C.oracleInitialScope : C.initialScope,
        )}
        {field(
          'db-username',
          C.username,
          <input
            id="db-username"
            className="input mono"
            autoComplete="off"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />,
        )}
        {field(
          'db-password',
          C.password,
          <input
            id="db-password"
            className="input"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />,
          connection === undefined ? undefined : C.passwordKeep,
        )}
        {field(
          'db-tls',
          C.tls,
          <select
            id="db-tls"
            className="select"
            value={tlsMode}
            onChange={(e) => setTlsMode(dbTlsModeSchema.parse(e.target.value))}
          >
            {dbTlsModeSchema.options.map((m) => (
              <option key={m} value={m} disabled={requiresVerifiedTls(type) && m === DbTlsMode.NoVerify}>
                {C.tlsLabel[m]}
              </option>
            ))}
          </select>,
          tlsMode === DbTlsMode.Verify && type === DbType.Clickhouse
            ? C.clickhouseTlsVerify
            : tlsMode === DbTlsMode.Verify && type === DbType.Oracle
              ? C.oracleTlsVerify
              : C.tlsHint[tlsMode],
        )}
        {mutation.isError && <ErrorState error={mutation.error} />}
        <div className="row">
          <Button type="submit" variant="primary" pending={mutation.isPending} disabled={!valid}>
            {COMMON_COPY.save}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function initialFailureHint(connection: DbConnectionDTO) {
  return !connection.database &&
    connection.type !== DbType.Mysql &&
    connection.type !== DbType.Goldendb &&
    connection.type !== DbType.Oracle
    ? C.initialFailure
    : '';
}

function SchemaDrawer({ connection, onClose }: { connection: DbConnectionDTO; onClose: () => void }) {
  const catalogs = useQuery(dbCatalogsQuery(connection.id));
  const [selected, setSelected] = useState<string>();
  const initial = catalogs.data?.database ?? connection.database;
  const database = selected ?? initial;
  const choices = new Set(catalogs.data?.databases);
  if (initial) choices.add(initial);
  const schema = useQuery(dbSchemaQuery(connection.id, database));
  return (
    <Drawer open onOpenChange={(open) => !open && onClose()} title={C.schemaTitle(connection.name)} size="lg">
      <div className="col">
        <div className="field">
          <label className="label" htmlFor="browse-database">
            {C.browseDatabase}
          </label>
          <select
            id="browse-database"
            className="select"
            value={database}
            disabled={!choices.size}
            onChange={(event) => setSelected(event.target.value)}
          >
            {!initial && (
              <option value="" disabled>
                {catalogs.isPending ? COMMON_COPY.loading : C.chooseDatabase}
              </option>
            )}
            {[...choices].map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <span className="hint">
            {connection.type === DbType.Oracle
              ? C.oracleBrowseHint
              : catalogs.isSuccess && !choices.size
                ? C.noCatalogs
                : C.browseHint}
          </span>
        </div>
        {catalogs.isError && initialFailureHint(connection)}
        {catalogs.isError && <ErrorState error={catalogs.error} onRetry={() => void catalogs.refetch()} />}
        {database !== '' && schema.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
        {schema.isError && <ErrorState error={schema.error} onRetry={() => void schema.refetch()} />}
        {schema.data?.tables.length === 0 && <p className="hint">{C.schemaEmpty}</p>}
        <div className="col" key={database}>
          {schema.data?.tables.map((table) => (
            <details key={table.name} className={styles.table}>
              <summary className="row">
                <span className="mono grow">{table.name}</span>
                {table.comment !== undefined && <span className="hint">{table.comment}</span>}
                {table.rows !== undefined && <span className="hint">{C.rows(table.rows)}</span>}
              </summary>
              <table className={styles.columns}>
                <tbody>
                  {table.columns.map((column) => (
                    <tr key={column.name}>
                      <td className="mono">{column.name}</td>
                      <td className="mono hint">{column.type}</td>
                      <td className="hint">
                        {[column.key, column.nullable ? C.nullable : ''].filter(Boolean).join(' ')}
                      </td>
                      <td className="hint">{column.comment ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          ))}
        </div>
      </div>
    </Drawer>
  );
}

function ConnectionCard({
  connection,
  onEdit,
  onSchema,
  onDelete,
}: {
  connection: DbConnectionDTO;
  onEdit: () => void;
  onSchema: () => void;
  onDelete: () => void;
}) {
  const test = useTestDbConnection();
  return (
    <article className="card pad col" aria-label={connection.name}>
      <span className="row">
        <span className="tile">
          <Icon name="db" />
        </span>
        <span className="section-title grow ellipsis">{connection.name}</span>
        <span className="chip">{C.typeLabel[connection.type]}</span>
        {connection.tlsMode !== DbTlsMode.Off && <span className="chip">{C.tlsChip[connection.tlsMode]}</span>}
      </span>
      <span className="hint mono ellipsis">
        {connection.username}@{connection.host}:{connection.port}
        {connection.database ? `/${connection.database}` : ` · ${C.defaultDatabase}`}
      </span>
      {test.data !== undefined && (
        <span className={test.data.ok ? styles.ok : 'error-text'} role="status">
          {test.data.ok
            ? C.testOk(test.data.serverVersion ?? '', test.data.database)
            : C.testFailed(test.data.error ?? '')}
          {!test.data.ok && initialFailureHint(connection)}
        </span>
      )}
      {test.isError && <ErrorState error={test.error} />}
      <div className="row wrap">
        <Button size="sm" icon="refresh" pending={test.isPending} onClick={() => test.mutate(connection.id)}>
          {C.test}
        </Button>
        <Button size="sm" icon="list" onClick={onSchema}>
          {C.schema}
        </Button>
        <Button size="sm" icon="edit" onClick={onEdit}>
          {C.edit}
        </Button>
        <Button size="sm" variant="ghost" icon="trash" onClick={onDelete}>
          {C.delete}
        </Button>
      </div>
    </article>
  );
}

type Open = { what: 'add' } | { what: 'edit' | 'schema' | 'delete'; connection: DbConnectionDTO } | { what: 'none' };

/** Database connections (M5-07, 11 §9). */
function ProjectConnections({ id }: { id: string }) {
  const project = useQuery(projectQuery(id));
  if (project.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (project.isError) return <ErrorState error={project.error} onRetry={() => void project.refetch()} />;
  const p = project.data;
  return (
    <Panel title={`${p.name} · ${C.projectSection}`}>
      <ProjectDatabases key={`${p.id}:${p.dbConnectionIds.join(',')}`} project={p} />
    </Panel>
  );
}

export function DatabasesPage() {
  const { projectId } = getRouteApi(ROUTE_IDS.databases).useSearch();
  const connections = useQuery(dbConnectionsQuery);
  const remove = useDeleteDbConnection();
  const [open, setOpen] = useState<Open>({ what: 'none' });
  const close = () => setOpen({ what: 'none' });
  // A form the assistant opened (15 §5): its values were checked by the backend against the same schema.
  const adding = usePendingForm(AssistantForm.AddDbConnection);
  const editing = usePendingForm(AssistantForm.EditDbConnection);
  const edited = connections.data?.find((c) => c.id === editing?.values.id);
  return (
    <div className="page">
      <div className="page-head">
        <div className="grow">
          <h1 className="title">{C.title}</h1>
          <p className="lede">{C.lede}</p>
        </div>
        <Button variant="primary" icon="plus" onClick={() => setOpen({ what: 'add' })}>
          {C.add}
        </Button>
      </div>
      {projectId && <ProjectConnections id={projectId} />}
      {connections.isPending && <p className="hint">{COMMON_COPY.loading}</p>}
      {connections.isError && <ErrorState error={connections.error} onRetry={() => void connections.refetch()} />}
      {connections.data?.length === 0 && <EmptyState icon="db" title={C.empty} body={C.emptyBody} />}
      <div className="grid-2">
        {connections.data?.map((c) => (
          <ConnectionCard
            key={`${c.id}:${c.updatedAt}`}
            connection={c}
            onEdit={() => setOpen({ what: 'edit', connection: c })}
            onSchema={() => setOpen({ what: 'schema', connection: c })}
            onDelete={() => setOpen({ what: 'delete', connection: c })}
          />
        ))}
      </div>
      {open.what === 'add' && <ConnectionDialog connection={undefined} onClose={close} />}
      {adding !== undefined && (
        <ConnectionDialog
          key={adding.seq}
          connection={undefined}
          prefill={prefillSchema.parse(adding.values)}
          onClose={clearPendingForm}
        />
      )}
      {editing !== undefined && edited !== undefined && (
        <ConnectionDialog
          key={editing.seq}
          connection={edited}
          prefill={prefillSchema.parse(editing.values)}
          onClose={clearPendingForm}
        />
      )}
      {open.what === 'edit' && <ConnectionDialog connection={open.connection} onClose={close} />}
      {open.what === 'schema' && <SchemaDrawer connection={open.connection} onClose={close} />}
      {open.what === 'delete' && (
        <Dialog
          open
          onOpenChange={(isOpen) => !isOpen && close()}
          title={C.deleteTitle(open.connection.name)}
          footer={
            <Button
              variant="danger"
              pending={remove.isPending}
              onClick={() =>
                remove.mutate(open.connection.id, {
                  onSuccess: () => {
                    toast(C.deleted);
                    close();
                  },
                })
              }
            >
              {C.delete}
            </Button>
          }
        >
          <p>{C.deleteBody}</p>
          {remove.isError && <ErrorState error={remove.error} />}
        </Dialog>
      )}
    </div>
  );
}
