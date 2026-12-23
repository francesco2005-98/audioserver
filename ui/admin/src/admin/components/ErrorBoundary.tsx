import React from 'react';
import i18n from '../i18n';
import { copyText } from '../utils/clipboard';
import InlineState from './InlineState';

type ErrorBoundaryProps = {
  children: React.ReactNode;
};

type ErrorBoundaryState = {
  error: Error | null;
};

export default class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // Keep the UX friendly, but preserve debugging info in the console.
    // eslint-disable-next-line no-console
    console.error('Admin UI crashed', error, info);
  }

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    const message = this.state.error?.message || i18n.t('crash.unknown');

    return (
      <div className="tab-shell">
        <div className="tab-shell__inner">
          <div className="card" style={{ maxWidth: 720, margin: '2rem auto' }}>
            <InlineState
              kind="error"
              title={i18n.t('crash.title')}
              message={message}
              action={{ label: i18n.t('crash.reload'), onClick: () => window.location.reload(), variant: 'primary' }}
              secondaryAction={{
                label: i18n.t('crash.copy'),
                onClick: () => {
                  void copyText(message);
                },
                variant: 'secondary',
              }}
            />
            <div style={{ fontSize: 'var(--fs-md)', color: 'var(--text-muted)' }}>
              {i18n.t('crash.hint')}
            </div>
          </div>
        </div>
      </div>
    );
  }
}

