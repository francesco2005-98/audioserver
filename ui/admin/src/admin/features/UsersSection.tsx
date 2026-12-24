import React from 'react';
import { useTranslation } from 'react-i18next';
import { useConfirm } from '../components/ConfirmDialog';
import { useGlobalAlert } from '../components/GlobalAlert';
import Modal from '../components/Modal';
import {
  deleteServerUser,
  listServerUsers,
  saveServerUser,
  MAX_PASSWORD_LENGTH,
  USERNAME_PATTERN,
  type ServerUser,
} from '../services/usersApi';

type Draft = { isNew: boolean; username: string; password: string; repeat: string; admin: boolean };

/** Why a draft cannot be saved yet, as the key of the sentence that says so. */
function problemWith(draft: Draft, users: ServerUser[]): string | null {
  if (draft.isNew) {
    if (!USERNAME_PATTERN.test(draft.username.trim())) return 'nameInvalid';
    // Saving would change that account instead of adding one.
    if (users.some((user) => user.username === draft.username.trim())) return 'nameTaken';
    if (!draft.password) return 'passwordRequired';
  }
  if (draft.password !== draft.repeat) return 'passwordMismatch';
  return null;
}

/**
 * The accounts of this server. They open this admin UI, and the Subsonic and network-drive access
 * next to it, so they are managed in the same place.
 */
export default function UsersSection(): JSX.Element {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const { push: pushAlert } = useGlobalAlert();
  const [users, setUsers] = React.useState<ServerUser[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [draftError, setDraftError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setUsers(await listServerUsers());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  React.useEffect(() => {
    void load();
  }, [load]);

  const admins = (users ?? []).filter((user) => user.admin).length;

  function edit(user: ServerUser | null): void {
    setDraftError(null);
    setDraft({
      isNew: !user,
      username: user?.username ?? '',
      password: '',
      repeat: '',
      // The first account has to be an admin for the login to protect anything.
      admin: user ? user.admin : admins === 0,
    });
  }

  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!draft || busy) return;
    const problem = problemWith(draft, users ?? []);
    if (problem) {
      setDraftError(t(`access.users.${problem}`));
      return;
    }
    setBusy(true);
    try {
      setUsers(
        await saveServerUser({
          username: draft.username.trim(),
          admin: draft.admin,
          ...(draft.password ? { password: draft.password } : {}),
        }),
      );
      setDraft(null);
    } catch (err) {
      setDraftError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(user: ServerUser): Promise<void> {
    const ok = await confirm({
      title: t('access.users.deleteTitle', { name: user.username }),
      message: t('access.users.deleteMessage'),
      confirmLabel: t('access.users.delete'),
      cancelLabel: t('access.users.cancel'),
      tone: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    try {
      setUsers(await deleteServerUser(user.username));
    } catch (err) {
      pushAlert({
        tone: 'error',
        title: t('access.users.deleteFailed'),
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="setup-section access-users">
      <header className="setup-section__head">
        <div className="setup-section__head-main">
          <span className="setup-section__eyebrow setup-section__eyebrow--info">
            {t('access.users.eyebrow')}
          </span>
          <h2 className="setup-section__title">{t('access.users.title')}</h2>
          <p className="setup-section__desc">{t('access.users.desc')}</p>
        </div>
        <button type="button" className="setup-btn" disabled={!users} onClick={() => edit(null)}>
          {t('access.users.add')}
        </button>
      </header>

      <div className="setup-rows">
        {error ? (
          <div className="setup-row" role="alert">
            <div className="setup-row__info">
              <div className="setup-row__desc">{error}</div>
            </div>
            <div className="setup-row__control">
              <button type="button" className="setup-btn" onClick={() => void load()}>
                {t('access.retry')}
              </button>
            </div>
          </div>
        ) : null}
        {users?.length === 0 ? (
          <div className="setup-row">
            <div className="setup-row__desc">{t('access.users.empty')}</div>
          </div>
        ) : null}
        {(users ?? []).map((user) => {
          const lastAdmin = user.admin && admins === 1;
          return (
            <div className="setup-row" key={user.username}>
              <div className="setup-row__info">
                <div className="setup-row__label">{user.username}</div>
                <div className="setup-row__desc">
                  {user.admin ? t('access.users.roleAdmin') : t('access.users.roleListener')}
                  {user.source === 'loxone' ? ` · ${t('access.users.fromLoxone')}` : ''}
                  {lastAdmin ? ` · ${t('access.users.lastAdmin')}` : ''}
                </div>
              </div>
              <div className="setup-row__control">
                <button
                  type="button"
                  className="setup-btn"
                  disabled={busy}
                  aria-label={t('access.users.editNamed', { name: user.username })}
                  onClick={() => edit(user)}
                >
                  {t('access.users.edit')}
                </button>
                <button
                  type="button"
                  className="setup-btn setup-btn--danger"
                  // The server refuses this too: without an admin the whole server is open.
                  disabled={busy || lastAdmin}
                  aria-label={t('access.users.deleteNamed', { name: user.username })}
                  onClick={() => void remove(user)}
                >
                  {t('access.users.delete')}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {draft ? (
        <Modal
          open
          onClose={() => setDraft(null)}
          backdropClassName="bridge-modal-backdrop"
          dialogClassName="bridge-modal bridge-modal--narrow"
          ariaLabelledBy="user-dialog-title"
          closeOnBackdrop={false}
        >
          <form onSubmit={(event) => void save(event)} style={{ display: 'contents' }}>
            <header className="bridge-modal__head">
              <div className="bridge-modal__head-text">
                <span className="bridge-modal__eyebrow">{t('access.users.eyebrow')}</span>
                <h3 id="user-dialog-title" className="bridge-modal__title">
                  {draft.isNew
                    ? t('access.users.addTitle')
                    : t('access.users.editTitle', { name: draft.username })}
                </h3>
              </div>
            </header>
            <div className="bridge-modal__body access-mqtt-form">
              {draft.isNew ? (
                <label className="access-field">
                  <span className="access-field__label">{t('access.users.nameLabel')}</span>
                  <span className="access-field__hint">{t('access.users.nameHint')}</span>
                  <input
                    className="access-field__input"
                    type="text"
                    data-autofocus
                    autoComplete="off"
                    maxLength={64}
                    value={draft.username}
                    onChange={(e) => setDraft({ ...draft, username: e.target.value })}
                  />
                </label>
              ) : null}
              <label className="access-field">
                <span className="access-field__label">
                  {draft.isNew ? t('access.users.passwordLabel') : t('access.users.newPasswordLabel')}
                </span>
                {draft.isNew ? null : (
                  <span className="access-field__hint">{t('access.users.keepPassword')}</span>
                )}
                <input
                  className="access-field__input"
                  type="password"
                  autoComplete="new-password"
                  maxLength={MAX_PASSWORD_LENGTH}
                  value={draft.password}
                  onChange={(e) => setDraft({ ...draft, password: e.target.value })}
                />
              </label>
              <label className="access-field">
                <span className="access-field__label">{t('access.users.repeatLabel')}</span>
                <input
                  className="access-field__input"
                  type="password"
                  autoComplete="new-password"
                  maxLength={MAX_PASSWORD_LENGTH}
                  value={draft.repeat}
                  onChange={(e) => setDraft({ ...draft, repeat: e.target.value })}
                />
              </label>
              <div className="access-mqtt__option">
                <span className="access-mqtt__option-text">
                  <span className="access-field__label">{t('access.users.adminLabel')}</span>
                  <span className="access-field__hint">{t('access.users.adminHint')}</span>
                </span>
                <button
                  type="button"
                  className={`setup-toggle${draft.admin ? ' is-on' : ''}`}
                  aria-label={t('access.users.adminLabel')}
                  aria-pressed={draft.admin}
                  onClick={() => setDraft({ ...draft, admin: !draft.admin })}
                />
              </div>
              {draftError ? (
                <p className="access-users__error" role="alert">
                  {draftError}
                </p>
              ) : null}
            </div>
            <footer className="bridge-modal__foot">
              <button
                type="button"
                className="bridge-modal__btn bridge-modal__btn--ghost"
                onClick={() => setDraft(null)}
              >
                {t('access.users.cancel')}
              </button>
              <span style={{ flex: 1 }} />
              <button type="submit" className="bridge-modal__btn" disabled={busy}>
                {busy ? t('access.users.saving') : t('access.users.save')}
              </button>
            </footer>
          </form>
        </Modal>
      ) : null}
    </section>
  );
}
