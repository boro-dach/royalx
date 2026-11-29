import React, { useState, useEffect } from 'react';
import { useApp } from '@/context/AppContext';
import { APP_CONFIG } from '@/shared/config';
import './AuthModal.css';

export default function AuthModal() {
  const {
    isAuthModalOpen,
    setIsAuthModalOpen,
    authModalMode,
    setAuthModalMode,
    isStandalone,
    tgUser,
    sessionToken,
    phoneLogin,
    phoneRegister,
    phoneBind
  } = useApp();

  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [refCode, setRefCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Extract referral code from URL if present
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const r = params.get('ref') || params.get('start');
      if (r) setRefCode(r.trim());
    }
  }, []);

  // Pre-fill phone if user already has one (e.g. in bind mode)
  useEffect(() => {
    if (tgUser?.phone) {
      setPhone(tgUser.phone);
    }
  }, [tgUser]);

  // Reset errors on mode change
  useEffect(() => {
    setError('');
  }, [authModalMode]);

  if (!isAuthModalOpen) return null;

  const isBindMode = authModalMode === 'bind';
  const isRegisterMode = authModalMode === 'register';
  const isLoginMode = authModalMode === 'login' || (!isBindMode && !isRegisterMode);

  // Can close only if already authenticated (e.g. in bind mode, or user has an active session)
  const canClose = Boolean(isBindMode || sessionToken || (tgUser?.id && !isStandalone));

  const handlePhoneChange = (e) => {
    let val = e.target.value;
    // Auto-prefix with + if user starts typing digits
    if (val && !val.startsWith('+')) {
      val = '+' + val;
    }
    setPhone(val);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    const cleanPhone = phone.trim();
    if (!cleanPhone || cleanPhone.length < 8) {
      setError('Введите корректный номер телефона (например, +79991234567)');
      return;
    }

    if (!password || password.length < 6) {
      setError('Пароль должен содержать не менее 6 символов');
      return;
    }

    setLoading(true);
    try {
      if (isBindMode) {
        const res = await phoneBind(cleanPhone, password);
        if (!res.success) setError(res.error || 'Ошибка привязки номера');
      } else if (isRegisterMode) {
        const res = await phoneRegister({
          phone: cleanPhone,
          password,
          name: name.trim(),
          referrerId: refCode.trim() || undefined
        });
        if (!res.success) setError(res.error || 'Ошибка регистрации');
      } else {
        const res = await phoneLogin(cleanPhone, password);
        if (!res.success) setError(res.error || 'Ошибка входа');
      }
    } catch (err: any) {
      setError(err.message || 'Произошла непредвиденная ошибка');
    } finally {
      setLoading(false);
    }
  };

  const botUrl = `https://t.me/${APP_CONFIG.botUsername || 'RXcasbot'}`;

  return (
    <div className="auth-modal-overlay">
      <div className="auth-modal-card">
        {canClose && (
          <button 
            type="button" 
            className="auth-close-btn" 
            onClick={() => setIsAuthModalOpen(false)}
            aria-label="Закрыть"
          >
            ✕
          </button>
        )}

        {/* Brand Header */}
        <div className="auth-header">
          <div className="auth-brand">
            ROYAL <span>X</span>
          </div>
          <h2 className="auth-title">
            {isBindMode ? 'Привязка телефона' : 'Вход в аккаунт'}
          </h2>
          <p className="auth-subtitle">
            {isBindMode
              ? 'Задайте номер и пароль для доступа к вашему аккаунту с любого устройства и браузера'
              : 'Войдите или создайте игровой профиль в один клик через Google'}
          </p>
        </div>

        {/* Bind Mode Notice */}
        {isBindMode && (
          <div className="auth-info-banner">
            <span>ℹ️</span>
            <div>
              Ваш баланс, уровень и статистика будут привязаны к указанному номеру. Вы сможете заходить на сайт с компьютера.
            </div>
          </div>
        )}

        {/* Error Banner */}
        {error && (
          <div className="auth-error-banner">
            <span>⚠️</span>
            <div>{error}</div>
          </div>
        )}

        {/* Google OAuth for standalone web users */}
        {!isBindMode ? (
          <div className="auth-form" style={{ gap: '12px' }}>
            <button
              type="button"
              className="auth-submit-btn"
              onClick={() => {
                const ref = typeof window !== 'undefined'
                  ? (new URLSearchParams(window.location.search).get('ref') || localStorage.getItem('rx_referrer_id') || '')
                  : '';
                const url = ref ? `/api/auth/google?referrerId=${encodeURIComponent(ref)}` : '/api/auth/google';
                window.location.href = url;
              }}
              style={{
                background: '#fff',
                color: '#1f1f1f',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '10px',
                fontWeight: 700,
                boxShadow: '0 4px 16px rgba(0, 0, 0, 0.25)'
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
                <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"/>
                <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"/>
                <path fill="#FBBC05" d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"/>
                <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"/>
              </svg>
              <span>Войти через Google</span>
            </button>
          </div>
        ) : (
        /* Auth Form (Bind Phone Mode) */
        <form className="auth-form" onSubmit={handleSubmit}>
          {/* Phone Field */}
          <div className="auth-field">
            <label className="auth-label">Номер телефона</label>
            <div className="auth-input-wrap">
              <span className="auth-input-icon">📱</span>
              <input
                type="tel"
                className="auth-input"
                placeholder="+7 (999) 000-00-00"
                value={phone}
                onChange={handlePhoneChange}
                autoComplete="tel"
                required
              />
            </div>
          </div>

          {/* Name Field (Only in register mode) */}
          {isRegisterMode && (
            <div className="auth-field">
              <label className="auth-label">Ваше имя или никнейм</label>
              <div className="auth-input-wrap">
                <span className="auth-input-icon">👤</span>
                <input
                  type="text"
                  className="auth-input"
                  placeholder="Игрок (необязательно)"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  autoComplete="name"
                />
              </div>
            </div>
          )}

          {/* Password Field */}
          <div className="auth-field">
            <label className="auth-label">
              {isBindMode ? 'Новый пароль' : 'Пароль'}
            </label>
            <div className="auth-input-wrap">
              <span className="auth-input-icon">🔒</span>
              <input
                type={showPassword ? 'text' : 'password'}
                className="auth-input"
                placeholder="Не менее 6 символов"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={isRegisterMode || isBindMode ? 'new-password' : 'current-password'}
                required
              />
              <button
                type="button"
                className="auth-toggle-pwd"
                onClick={() => setShowPassword(!showPassword)}
                tabIndex={-1}
              >
                {showPassword ? '👁️' : '👁️‍🗨️'}
              </button>
            </div>
          </div>

          {/* Referral Code Field (Only in register mode) */}
          {isRegisterMode && (
            <div className="auth-field">
              <label className="auth-label">Реферальный код (если есть)</label>
              <div className="auth-input-wrap">
                <span className="auth-input-icon">🎁</span>
                <input
                  type="text"
                  className="auth-input"
                  placeholder="ID пригласившего"
                  value={refCode}
                  onChange={(e) => setRefCode(e.target.value)}
                />
              </div>
            </div>
          )}

          {/* Submit Button */}
          <button
            type="submit"
            className={`auth-submit-btn ${loading ? 'loading' : ''}`}
            disabled={loading}
          >
            {loading ? (
              <>
                <span className="auth-spinner"></span>
                Подождите...
              </>
            ) : isBindMode ? (
              'Привязать к аккаунту'
            ) : isRegisterMode ? (
              'Создать аккаунт 🚀'
            ) : (
              'Войти в аккаунт'
            )}
          </button>
        </form>
        )}

        {/* Footer info & Telegram shortcut */}
        <div className="auth-footer">
          {!isBindMode && (
            <div className="auth-switch-prompt">
              {isLoginMode ? (
                <>
                  Ещё нет аккаунта?
                  <button
                    type="button"
                    className="auth-switch-link"
                    onClick={() => setAuthModalMode('register')}
                  >
                    Зарегистрироваться
                  </button>
                </>
              ) : (
                <>
                  Уже есть аккаунт?
                  <button
                    type="button"
                    className="auth-switch-link"
                    onClick={() => setAuthModalMode('login')}
                  >
                    Войти
                  </button>
                </>
              )}
            </div>
          )}

          {isStandalone && !isBindMode && (
            <>
              <div className="auth-divider">или</div>
              <a
                href={botUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="auth-tg-btn"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                  <path d="M21.5 2.5L2 10.5L9.5 14L18 6.5L12 15.5L18.5 21.5L21.5 2.5Z" fill="#38bdf8" fillOpacity="0.25" stroke="#38bdf8" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                <span>Играть в Telegram-боте</span>
              </a>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
