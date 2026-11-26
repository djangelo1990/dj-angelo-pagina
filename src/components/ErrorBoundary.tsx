import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'Ocurrió un error inesperado en la aplicación.',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('ErrorBoundary caught:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#08080A] text-[#FAFAFA] flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-[#131318] border border-white/10 rounded-xl p-8 space-y-4">
            <h2 className="font-display text-2xl font-bold tracking-wide text-white">
              Ocurrió un inconveniente
            </h2>
            <p className="text-sm text-zinc-400 leading-relaxed">
              No pudimos completar esta operación en este momento. Verificá tu conexión o intentá recargar la página.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-5 py-2.5 text-sm font-semibold text-white bg-[#E11D2E] hover:bg-[#C81625] rounded-lg transition-colors"
            >
              Recargar catálogo
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
