import React, { useState } from 'react';
import { useApp } from '@/context/AppContext';
import { CheckIcon, CloseIcon, TetherIcon } from '@/shared/ui/Icons';

export default function WithdrawModal() {
  const { setActiveModal, closeModal, isClosingModal, balance, setBalance, showToast, wagerRequired, userStats, tgUser, getAuthHeaders } = useApp();
  const [paymentMethod, setPaymentMethod] = useState('cryptobot'); // 'cryptobot' | 'xrocket' | 'laveshka' | 'usdt_trc20' | 'gram_ton'
  const [amount, setAmount] = useState('50');
  const [walletAddress, setWalletAddress] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const presets = ['10', '25', '50', '100', '250'];
  const currentUserId = tgUser?.id || '3982051';

  const handleWithdraw = async () => {
    const num = parseFloat(amount);
    if (isNaN(num) || num <= 0) return;
    const totalDeposits = parseFloat(String(userStats?.totalDeposits || 0)) || 0;
    if (totalDeposits < 5) {
      const remainingDep = Math.max(0, 5 - totalDeposits);
      showToast(`❌ Вывод доступен только при депозите от $5.00! Пополните ещё на $${remainingDep.toFixed(2)}`, true);
      return;
    }
    if (wagerRequired > 0) {
      showToast(`❌ Вывод недоступен! Отыграйте еще $${wagerRequired.toFixed(2)}`, true);
      return;
    }
    if (num < 5) {
      showToast('❌ Минимальная сумма вывода $5.00', true);
      return;
    }
    if (balance < num) {
      showToast('❌ Недостаточно средств на балансе!', true);
      return;
    }

    if (String(currentUserId).startsWith('guest_') && (paymentMethod === 'cryptobot' || paymentMethod === 'xrocket' || paymentMethod === 'laveshka')) {
      showToast('❌ Для получения чека в боте откройте приложение через Telegram!', true);
      return;
    }

    if ((paymentMethod === 'usdt_trc20' || paymentMethod === 'gram_ton') && (!walletAddress.trim() || walletAddress.trim().length < 8)) {
      showToast('❌ Укажите корректный адрес кошелька для выплаты!', true);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await fetch('/api/payments/withdraw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(getAuthHeaders ? getAuthHeaders() : {}) },
        body: JSON.stringify({
          userId: currentUserId,
          method: paymentMethod,
          amount: num,
          address: (paymentMethod === 'cryptobot' || paymentMethod === 'xrocket' || paymentMethod === 'laveshka') ? '' : walletAddress.trim()
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setBalance(prev => Math.max(0, parseFloat((prev - num).toFixed(2))));
        if (data.manualWithdraw) {
          const methodLabel = paymentMethod === 'cryptobot' ? 'CryptoBot' : (paymentMethod === 'xrocket' ? 'xRocket' : (paymentMethod === 'laveshka' ? 'Lave Pay' : 'кошелёк'));
          showToast(`📥 Заявка #${data.withdrawalId} отправлена! Чек поступит в бота сразу после одобрения.`);
        } else {
          showToast(`🚀 Выплата $${num.toFixed(2)} отправлена!`);
        }
        closeModal();
      } else {
        showToast(data.error || 'Ошибка вывода средств', true);
      }
    } catch (e) {
      showToast('Сетевая ошибка при выводе', true);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className={`modal-overlay ${isClosingModal ? 'closing' : ''}`} onClick={closeModal}>
      <div className={`modal-container ${isClosingModal ? 'closing' : ''}`} onClick={e => e.stopPropagation()}>
        {/* Modal Header */}
        <div className="modal-header">
          {/* Mode Switcher Tabs */}
          <div className="modal-tab-toggle">
            <button className="modal-tab-btn" onClick={() => setActiveModal('deposit')}>Пополнение</button>
            <button className="modal-tab-btn active">Вывод средств</button>
          </div>
          <button className="modal-close-btn" onClick={closeModal}>
            <CloseIcon size={15} color="#8a8f99" />
          </button>
        </div>

        {/* Hero Top Banner Inside Modal Box */}
        <div className="modal-banner-box">
          <img src="/withdraw-banner.png" alt="Withdraw Balance" className="modal-banner-img" decoding="async" />
        </div>

        <div className="modal-body-clean">
          {/* Payment Method Selector */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {/* 1. CryptoBot */}
            <div 
              className={`payment-method-card ${paymentMethod === 'cryptobot' ? 'active' : ''}`}
              onClick={() => setPaymentMethod('cryptobot')}
            >
              <img src="/cryptobot-avatar.jpg" alt="CryptoBot" className="payment-avatar" decoding="async" />
              <div style={{ flex: 1 }}>
                <div className="payment-title" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>CryptoPay (CryptoBot)</span>
                  <span style={{ fontSize: '10px', background: 'rgba(0,180,216,0.15)', color: '#00b4d8', padding: '1px 6px', borderRadius: '4px', fontWeight: '800' }}>
                    Чек в бота
                  </span>
                </div>
                <div className="payment-sub">Официальный чек в бот @CryptoBot • Быстрое одобрение</div>
              </div>
              {paymentMethod === 'cryptobot' && (
                <div className="payment-check-badge">
                  <CheckIcon size={12} color="#05140d" />
                </div>
              )}
            </div>

            {/* 2. xRocket */}
            <div 
              className={`payment-method-card ${paymentMethod === 'xrocket' ? 'active' : ''}`}
              onClick={() => setPaymentMethod('xrocket')}
            >
              <img src="/xrocket.jpg" alt="xRocket" className="payment-avatar" decoding="async" />
              <div style={{ flex: 1 }}>
                <div className="payment-title" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>xRocket Pay</span>
                  <span style={{ fontSize: '10px', background: 'rgba(255,107,0,0.15)', color: '#ff7b00', padding: '1px 6px', borderRadius: '4px', fontWeight: '800' }}>
                    Чек в бота
                  </span>
                </div>
                <div className="payment-sub">Официальный чек в бот @xrocket • Быстрое одобрение</div>
              </div>
              {paymentMethod === 'xrocket' && (
                <div className="payment-check-badge">
                  <CheckIcon size={12} color="#05140d" />
                </div>
              )}
            </div>

            {/* 3. Lave Pay (@laveshka) */}
            <div 
              className={`payment-method-card ${paymentMethod === 'laveshka' ? 'active' : ''}`}
              onClick={() => setPaymentMethod('laveshka')}
            >
              <img src="/laveshka.jpg" alt="Lave Pay" className="payment-avatar" decoding="async" />
              <div style={{ flex: 1 }}>
                <div className="payment-title" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>Lave Pay (@laveshka)</span>
                  <span style={{ fontSize: '10px', background: 'rgba(0,200,83,0.15)', color: '#00e676', padding: '1px 6px', borderRadius: '4px', fontWeight: '800' }}>
                    Чек в бота
                  </span>
                </div>
                <div className="payment-sub">Официальный чек в @laveshka • 0% комиссии • Мгновенно</div>
              </div>
              {paymentMethod === 'laveshka' && (
                <div className="payment-check-badge">
                  <CheckIcon size={12} color="#05140d" />
                </div>
              )}
            </div>

            {/* 4. USDT TRC-20 */}
            <div 
              className={`payment-method-card ${paymentMethod === 'usdt_trc20' ? 'active' : ''}`}
              onClick={() => setPaymentMethod('usdt_trc20')}
            >
              <img src="/usdt-trc20.png" alt="USDT TRC-20" className="payment-avatar" decoding="async" />
              <div style={{ flex: 1 }}>
                <div className="payment-title" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>USDT (TRC-20)</span>
                  <span style={{ fontSize: '10px', background: 'rgba(0,230,153,0.15)', color: '#00e699', padding: '1px 6px', borderRadius: '4px', fontWeight: '800' }}>
                    На адрес Tron
                  </span>
                </div>
                <div className="payment-sub">На кошелёк Tron (T...) • Ручная выплата 24/7</div>
              </div>
              {paymentMethod === 'usdt_trc20' && (
                <div className="payment-check-badge">
                  <CheckIcon size={12} color="#05140d" />
                </div>
              )}
            </div>

            {/* 4. Gram / TON */}
            <div 
              className={`payment-method-card ${paymentMethod === 'gram_ton' ? 'active' : ''}`}
              onClick={() => setPaymentMethod('gram_ton')}
            >
              <img src="/gram.jpg" alt="Gram (TON)" className="payment-avatar" decoding="async" />
              <div style={{ flex: 1 }}>
                <div className="payment-title" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>Gram / TON</span>
                  <span style={{ fontSize: '10px', background: 'rgba(0,180,216,0.15)', color: '#00b4d8', padding: '1px 6px', borderRadius: '4px', fontWeight: '800' }}>
                    На адрес TON
                  </span>
                </div>
                <div className="payment-sub">На кошелёк TON (UQ... / EQ...) • Быстрая выплата</div>
              </div>
              {paymentMethod === 'gram_ton' && (
                <div className="payment-check-badge">
                  <CheckIcon size={12} color="#05140d" />
                </div>
              )}
            </div>
          </div>

          {/* Hint for Telegram Checks (CryptoBot, xRocket & Lave Pay) */}
          {(paymentMethod === 'cryptobot' || paymentMethod === 'xrocket' || paymentMethod === 'laveshka') && (
            <div style={{
              background: 'rgba(255, 255, 255, 0.04)',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: '10px',
              padding: '10px 12px',
              fontSize: '12px',
              lineHeight: '1.4',
              color: '#9aa0a6',
              display: 'flex',
              alignItems: 'center',
              gap: '8px'
            }}>
              <span style={{ fontSize: '16px' }}>⚡</span>
              <span>
                Заявка поступит администраторам. После одобрения официальный чек на <b>${amount || '0'} USDT</b> моментально придёт вам в личные сообщения этого бота!
              </span>
            </div>
          )}

          {/* Wallet Address Input for TRC-20 and Gram/TON */}
          {(paymentMethod === 'usdt_trc20' || paymentMethod === 'gram_ton') && (
            <div>
              <div className="section-title-sub">
                {paymentMethod === 'usdt_trc20' ? 'Ваш адрес кошелька USDT TRC-20 (начинается на T)' : 'Ваш адрес кошелька Gram / TON (начинается на UQ или EQ)'}
              </div>
              <input 
                type="text"
                className="promo-input"
                style={{ width: '100%', padding: '12px 14px', fontSize: '13px', fontFamily: 'monospace' }}
                value={walletAddress}
                onChange={e => setWalletAddress(e.target.value)}
                placeholder={paymentMethod === 'usdt_trc20' ? 'TYDzsYUEpvnYmQk4zGP9sWWcTEd...' : 'UQCq7UgQ1bhs9pI8dw5juHB1cY...'}
              />
            </div>
          )}

          {/* Amount Selection */}
          <div>
            <div className="section-title-sub">Сумма вывода (USDT)</div>
            <div className="amount-input-wrapper">
              <span className="currency-symbol">
                <TetherIcon size={22} />
              </span>
              <input 
                type="number"
                className="amount-input"
                value={amount}
                onChange={e => setAmount(e.target.value)}
                placeholder="50"
              />
            </div>

            <div className="presets-grid">
              {presets.map(p => (
                <button 
                  key={p} 
                  type="button"
                  className={`preset-btn ${amount === p ? 'active' : ''}`}
                  onClick={() => setAmount(p)}
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '3px' }}
                >
                  <TetherIcon size={12} /> {p}
                </button>
              ))}
            </div>
          </div>

          {/* Minimum Deposit Requirement Status Box */}
          {(parseFloat(String(userStats?.totalDeposits || 0)) || 0) < 5 && (
            <div style={{
              background: 'rgba(255, 77, 77, 0.08)',
              border: '1px solid rgba(255, 77, 77, 0.3)',
              borderRadius: '12px',
              padding: '10px 14px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '18px' }}>🔒</span>
                <div>
                  <div style={{ fontSize: '12px', fontWeight: '700', color: '#ff5252' }}>
                    Требуется депозит от $5.00
                  </div>
                  <div style={{ fontSize: '11px', color: '#8a8f99' }}>
                    Пополнено: <span style={{ color: '#fff', fontWeight: '700' }}>${(parseFloat(String(userStats?.totalDeposits || 0)) || 0).toFixed(2)}</span> / $5.00
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal('deposit')}
                style={{
                  background: 'rgba(0, 230, 153, 0.16)',
                  color: '#00e699',
                  border: '1px solid rgba(0, 230, 153, 0.35)',
                  padding: '5px 10px',
                  borderRadius: '8px',
                  fontSize: '11px',
                  fontWeight: '700',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap'
                }}
              >
                Пополнить
              </button>
            </div>
          )}

          {/* Submit Button */}
          <button 
            type="button"
            className="banner-btn deposit-submit-btn"
            style={(parseFloat(String(userStats?.totalDeposits || 0)) || 0) < 5 ? { background: 'linear-gradient(135deg, rgba(255, 77, 77, 0.3), rgba(211, 47, 47, 0.5))', border: '1px solid rgba(255, 77, 77, 0.5)', color: '#ffb3b3' } : {}}
            disabled={isSubmitting}
            onClick={handleWithdraw}
          >
            {isSubmitting ? 'Отправка заявки...' : (
              (parseFloat(String(userStats?.totalDeposits || 0)) || 0) < 5
                ? 'Нужен депозит от 5.00 USDT'
                : (paymentMethod === 'cryptobot'
                  ? `Запросить чек CryptoBot ($${amount})`
                  : paymentMethod === 'xrocket'
                    ? `Запросить чек xRocket ($${amount})`
                    : paymentMethod === 'laveshka'
                      ? `Запросить чек Lave Pay ($${amount})`
                      : paymentMethod === 'usdt_trc20' 
                        ? 'Запросить вывод на USDT TRC-20' 
                        : 'Запросить вывод на Gram (TON)')
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
