import React, { useState, useEffect, useRef } from 'react';
import { useApp } from '@/context/AppContext';
import { APP_CONFIG } from '@/shared/config';
import { CloseIcon, HeadphonesIcon, SendIcon } from '@/shared/ui/Icons';

const SUPPORT_TOPICS = [
  { id: 'deposit',  title: 'Пополнение',       icon: '💳' },
  { id: 'withdraw', title: 'Вывод средств',     icon: '💸' },
  { id: 'games',    title: 'Игры и ставки',     icon: '🎰' },
  { id: 'promo',    title: 'Бонусы и промо',    icon: '🎁' },
  { id: 'account',  title: 'Аккаунт',           icon: '👤' },
  { id: 'other',    title: 'Другое',            icon: '📋' }
];

const TOPIC_FAQS = {
  deposit: [
    { q: 'Как быстро зачисляются средства?', a: 'Пополнения через @CryptoBot, @xrocket и Lave Pay зачисляются моментально. При прямом переводе USDT TRC-20 или TON зачисление происходит после 1 подтверждения сети (обычно 1–3 мин).' },
    { q: 'Что делать, если деньги не поступили?', a: 'Если в течение 5 минут баланс не обновился — создайте тикет, укажите ваш ID и прикрепите TXID или скриншот чека.' },
    { q: 'Минимальная сумма депозита?', a: 'От $0.50 через платёжные боты, от $1.00 при пополнении через TON/TRC-20.' }
  ],
  withdraw: [
    { q: 'Регламент обработки заявок?', a: 'Автовывод через CryptoBot чеками — моментально 24/7. Прямые переводы USDT TRC-20 и TON — от 5 до 30 минут.' },
    { q: 'Есть ли комиссия за вывод?', a: 'Комиссия платформы 0%. Вы получаете ровно ту сумму, что указали в заявке.' },
    { q: 'Что такое вагер?', a: 'Вагер накладывается только при активации специальных бонусов. Прогресс отыгрыша можно проверить в Личном Кабинете.' }
  ],
  games: [
    { q: 'Как проверяется честность (Provably Fair)?', a: 'Все исходы генерируются на сервере прозрачным алгоритмом. Эмодзи-игры используют Telegram Dice Engine.' },
    { q: 'Что будет, если отключится интернет?', a: 'Каждая ставка регистрируется на защищённом сервере мгновенно. Выигрыш будет зачислен даже если приложение закрылось.' }
  ],
  promo: [
    { q: 'Как активировать промокод?', a: 'В разделе «Акции» в приложении или командой /promo КОД боту в Telegram.' },
    { q: 'Где брать промокоды?', a: 'Свежие промокоды публикуются в официальном Telegram-канале и в игровом чате.' }
  ],
  account: [
    { q: 'Как изменить данные профиля?', a: 'Данные профиля синхронизируются с вашим Telegram-аккаунтом автоматически.' },
    { q: 'Как привязать реферала?', a: 'Пройдите по реферальной ссылке партнёра до первой игры — привязка произойдёт автоматически.' }
  ],
  other: [
    { q: 'Как связаться с поддержкой?', a: 'Создайте тикет в приложении — поддержка ответит прямо в чате тикета!' }
  ]
};

export default function SupportModal() {
  const { closeModal, isClosingModal, showToast, tgUser, getAuthHeaders } = useApp();
  const [view, setView] = useState('main'); // main | tickets | ticket | chat
  const [activeTopic, setActiveTopic] = useState('deposit');
  const [openFaqIndex, setOpenFaqIndex] = useState(0);

  // Ticket form state
  const [ticketTopic, setTicketTopic] = useState('deposit');
  const [ticketMessage, setTicketMessage] = useState('');
  const [ticketSending, setTicketSending] = useState(false);

  // Tickets list & chat state
  const [myTickets, setMyTickets] = useState<any[]>([]);
  const [loadingTickets, setLoadingTickets] = useState(false);
  const [activeTicket, setActiveTicket] = useState<any>(null);
  const [chatInput, setChatInput] = useState('');
  const [chatSending, setChatSending] = useState(false);
  const chatEndRef = useRef<HTMLDivElement>(null);

  const currentUserId = tgUser?.id || '—';
  const userName = tgUser?.first_name || tgUser?.username || 'Игрок';
  const supportNick = APP_CONFIG.supportUsername || 'MartinCartier';

  const currentFaqs = TOPIC_FAQS[activeTopic] || [];
  const totalUnread = myTickets.reduce((sum, t) => sum + (t.unreadByUser || 0), 0);

  const loadMyTickets = async (silent = false) => {
    if (!silent) setLoadingTickets(true);
    try {
      const res = await fetch('/api/support/my-tickets', {
        headers: { ...(getAuthHeaders ? getAuthHeaders() : {}) }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success) setMyTickets(data.tickets || []);
      }
    } catch (e) {}
    finally {
      if (!silent) setLoadingTickets(false);
    }
  };

  const openTicketChat = async (ticketId: string) => {
    try {
      const res = await fetch(`/api/support/ticket/${ticketId}`, {
        headers: { ...(getAuthHeaders ? getAuthHeaders() : {}) }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setActiveTicket(data.ticket);
          setView('chat');
          loadMyTickets(true);
        }
      }
    } catch (e) {
      showToast('❌ Не удалось загрузить чат тикета');
    }
  };

  useEffect(() => {
    loadMyTickets(true);
  }, []);

  // Poll active ticket chat every 4 seconds
  useEffect(() => {
    if (view !== 'chat' || !activeTicket?.id) return;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/support/ticket/${activeTicket.id}`, {
          headers: { ...(getAuthHeaders ? getAuthHeaders() : {}) }
        });
        if (res.ok) {
          const data = await res.json();
          if (data.success) setActiveTicket(data.ticket);
        }
      } catch (e) {}
    }, 4000);
    return () => clearInterval(timer);
  }, [view, activeTicket?.id]);

  // Auto-scroll chat to bottom
  useEffect(() => {
    if (view === 'chat') {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [activeTicket?.messages?.length, view]);

  const handleCopyId = () => {
    try {
      if (navigator?.clipboard?.writeText) {
        navigator.clipboard.writeText(String(currentUserId));
      } else {
        const ta = document.createElement('textarea');
        ta.value = String(currentUserId);
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      showToast('✅ ID скопирован в буфер обмена!');
    } catch (e) {
      showToast(`ID: ${currentUserId}`);
    }
  };

  const handleContactSupport = () => {
    const prefilledText = `Здравствуйте! Мой ID: ${currentUserId}\nИмя: ${userName}\nВопрос: `;
    const url = `https://t.me/${supportNick}?text=${encodeURIComponent(prefilledText)}`;
    if (typeof window !== 'undefined' && window.Telegram?.WebApp?.openTelegramLink) {
      window.Telegram.WebApp.openTelegramLink(url);
    } else {
      window.open(url, '_blank');
    }
  };

  const handleSendTicket = async () => {
    if (!ticketMessage.trim() || ticketMessage.trim().length < 3) {
      showToast('⚠️ Сообщение слишком короткое (минимум 3 символа)');
      return;
    }
    setTicketSending(true);
    try {
      const topicLabel = SUPPORT_TOPICS.find(t => t.id === ticketTopic)?.title || ticketTopic;
      const res = await fetch('/api/support/ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(getAuthHeaders ? getAuthHeaders() : {}) },
        body: JSON.stringify({
          userId: currentUserId,
          userName,
          topic: topicLabel,
          message: ticketMessage.trim()
        })
      });
      const data = await res.json();
      if (data.success) {
        setTicketMessage('');
        showToast(`✅ Тикет ${data.ticketId} создан!`);
        await loadMyTickets(true);
        if (data.ticket) {
          setActiveTicket(data.ticket);
          setView('chat');
        } else {
          setView('tickets');
        }
      } else {
        showToast(`❌ ${data.error || 'Ошибка отправки'}`);
      }
    } catch (e) {
      showToast('❌ Не удалось отправить тикет. Попробуйте позже.');
    } finally {
      setTicketSending(false);
    }
  };

  const handleSendChatReply = async () => {
    if (!chatInput.trim() || !activeTicket?.id || chatSending) return;
    setChatSending(true);
    try {
      const res = await fetch(`/api/support/ticket/${activeTicket.id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(getAuthHeaders ? getAuthHeaders() : {}) },
        body: JSON.stringify({ text: chatInput.trim() })
      });
      const data = await res.json();
      if (data.success) {
        setActiveTicket(data.ticket);
        setChatInput('');
        loadMyTickets(true);
      } else {
        showToast(`❌ ${data.error || 'Ошибка отправки'}`);
      }
    } catch (e) {
      showToast('❌ Ошибка сети');
    } finally {
      setChatSending(false);
    }
  };

  return (
    <div className={`modal-overlay ${isClosingModal ? 'closing' : ''}`} onClick={closeModal}>
      <div
        className={`modal-container ${isClosingModal ? 'closing' : ''}`}
        onClick={e => e.stopPropagation()}
        style={{ maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
      >
        {/* Header */}
        <div className="modal-header" style={{ flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <div style={{
              width: '28px', height: '28px', borderRadius: '8px',
              background: 'rgba(0, 230, 153, 0.15)',
              display: 'flex', alignItems: 'center', justifyContent: 'center'
            }}>
              <HeadphonesIcon size={16} color="#00e699" />
            </div>
            <div>
              <div className="modal-title" style={{ fontSize: '15px' }}>Центр Поддержки</div>
              <div style={{ fontSize: '11px', color: '#8a8f99' }}>Решаем любые вопросы 24/7</div>
            </div>
          </div>
          <button className="modal-close-btn" onClick={closeModal}>
            <CloseIcon size={15} color="#8a8f99" />
          </button>
        </div>

        {/* View switcher tabs */}
        <div style={{
          display: 'flex', gap: '6px', padding: '0 16px 10px', flexShrink: 0,
          borderBottom: '1px solid rgba(255,255,255,0.05)'
        }}>
          {[
            { id: 'main', label: '📖 FAQ' },
            { id: 'tickets', label: `💬 Тикеты${totalUnread > 0 ? ` (${totalUnread})` : myTickets.length > 0 ? ` (${myTickets.length})` : ''}` },
            { id: 'ticket', label: '➕ Новый' }
          ].map(v => {
            const isActive = view === v.id || (view === 'chat' && v.id === 'tickets');
            return (
              <button
                key={v.id}
                type="button"
                onClick={() => {
                  setView(v.id);
                  if (v.id === 'tickets') loadMyTickets();
                }}
                style={{
                  flex: 1, padding: '8px 6px', borderRadius: '10px', fontSize: '12px', fontWeight: 700,
                  border: isActive ? '1px solid #00e699' : '1px solid rgba(255,255,255,0.08)',
                  background: isActive ? 'rgba(0, 230, 153, 0.12)' : 'rgba(255,255,255,0.03)',
                  color: isActive ? '#00e699' : '#8a8f99', cursor: 'pointer', transition: 'all 0.15s',
                  whiteSpace: 'nowrap'
                }}
              >
                {v.label}
              </button>
            );
          })}
        </div>

        {/* Scrollable Content */}
        <div style={{ overflowY: 'auto', padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '12px', flex: 1 }}>

          {/* ───── FAQ VIEW ───── */}
          {view === 'main' && (
            <>
              {/* User ID Card */}
              <div style={{
                background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)',
                borderRadius: '14px', padding: '10px 14px',
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px'
              }}>
                <div>
                  <div style={{ fontSize: '11px', color: '#8a8f99' }}>Ваш профиль в системе</div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#fff', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span>ID: {currentUserId}</span>
                    <span style={{ fontSize: '10px', background: 'rgba(0,230,153,0.15)', color: '#00e699', padding: '1px 6px', borderRadius: '4px', fontWeight: 600 }}>
                      Активен 🟢
                    </span>
                  </div>
                </div>
                <button type="button" className="preset-btn" onClick={handleCopyId}
                  style={{ padding: '6px 12px', fontSize: '11px', width: 'auto' }}>
                  📋 Скопировать
                </button>
              </div>

              {/* Topic Tabs */}
              <div>
                <div style={{ fontSize: '11px', fontWeight: 800, color: '#8a8f99', textTransform: 'uppercase', marginBottom: '8px', letterSpacing: '0.5px' }}>
                  ТЕМАТИКА ВОПРОСА
                </div>
                <div style={{ display: 'flex', gap: '6px', overflowX: 'auto', scrollbarWidth: 'none', paddingBottom: '2px' }}>
                  {SUPPORT_TOPICS.map(topic => (
                    <button
                      key={topic.id}
                      type="button"
                      onClick={() => { setActiveTopic(topic.id); setOpenFaqIndex(0); }}
                      style={{
                        display: 'flex', alignItems: 'center', gap: '6px',
                        padding: '8px 12px', borderRadius: '12px', whiteSpace: 'nowrap',
                        border: activeTopic === topic.id ? '1px solid #00e699' : '1px solid rgba(255,255,255,0.08)',
                        background: activeTopic === topic.id ? 'rgba(0,230,153,0.12)' : 'rgba(255,255,255,0.03)',
                        color: activeTopic === topic.id ? '#00e699' : '#fff',
                        fontSize: '12px', fontWeight: 700, cursor: 'pointer', transition: 'all 0.15s'
                      }}
                    >
                      <span>{topic.icon}</span><span>{topic.title}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* FAQ Accordion */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '11px', fontWeight: 800, color: '#8a8f99', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                  ЧАСТЫЕ ВОПРОСЫ
                </div>
                {currentFaqs.map((faq, idx) => {
                  const isOpen = openFaqIndex === idx;
                  return (
                    <div key={idx} style={{
                      background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)',
                      borderRadius: '12px', overflow: 'hidden'
                    }}>
                      <button type="button" onClick={() => setOpenFaqIndex(isOpen ? -1 : idx)}
                        style={{
                          width: '100%', padding: '12px 14px', background: 'transparent', border: 'none',
                          color: '#fff', fontSize: '12.5px', fontWeight: 600, textAlign: 'left',
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', cursor: 'pointer'
                        }}>
                        <span>{faq.q}</span>
                        <span style={{ transform: isOpen ? 'rotate(180deg)' : 'rotate(0)', transition: 'transform 0.2s', fontSize: '10px', color: '#8a8f99', flexShrink: 0 }}>▼</span>
                      </button>
                      {isOpen && (
                        <div style={{ padding: '0 14px 12px', fontSize: '12px', color: '#8a8f99', lineHeight: '1.5', borderTop: '1px solid rgba(255,255,255,0.04)', paddingTop: '8px' }}>
                          {faq.a}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Live Agent CTA */}
              <div style={{
                background: 'linear-gradient(135deg, rgba(0,230,153,0.08) 0%, rgba(20,23,33,0.6) 100%)',
                border: '1px solid rgba(0,230,153,0.25)', borderRadius: '14px', padding: '14px',
                display: 'flex', flexDirection: 'column', gap: '10px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff' }}>Не нашли ответ?</div>
                  <span style={{ fontSize: '11px', color: '#00e699', fontWeight: 600 }}>● Онлайн</span>
                </div>
                <div style={{ fontSize: '11px', color: '#8a8f99', lineHeight: '1.4' }}>
                  Оператор ответит на ваше обращение в Telegram и поможет решить любую проблему.
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button type="button" className="banner-btn" onClick={handleContactSupport}
                    style={{ flex: 1, padding: '11px', fontSize: '12px', fontWeight: 800, borderRadius: '12px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}>
                    <span>↗ @{supportNick}</span>
                  </button>
                  <button type="button" className="preset-btn" onClick={() => setView('ticket')}
                    style={{ flex: 1, padding: '11px', fontSize: '12px', fontWeight: 700, borderRadius: '12px', width: 'auto' }}>
                    🎫 Тикет
                  </button>
                </div>
              </div>
            </>
          )}

          {/* ───── MY TICKETS LIST VIEW ───── */}
          {view === 'tickets' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ fontSize: '11px', fontWeight: 800, color: '#8a8f99', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                  ВАШИ ОБРАЩЕНИЯ
                </div>
                <button type="button" className="preset-btn" onClick={() => loadMyTickets()} style={{ padding: '4px 10px', fontSize: '11px', width: 'auto' }}>
                  🔄 Обновить
                </button>
              </div>

              {loadingTickets ? (
                <div style={{ textAlign: 'center', color: '#8a8f99', padding: '24px', fontSize: '13px' }}>Загрузка...</div>
              ) : myTickets.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '28px 16px', background: 'rgba(255,255,255,0.02)', borderRadius: '14px', border: '1px solid rgba(255,255,255,0.05)' }}>
                  <div style={{ fontSize: '32px', marginBottom: '8px' }}>🎫</div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#fff', marginBottom: '4px' }}>У вас пока нет тикетов</div>
                  <div style={{ fontSize: '11.5px', color: '#8a8f99', marginBottom: '14px' }}>Создайте обращение, и поддержка ответит вам прямо здесь</div>
                  <button type="button" className="banner-btn" onClick={() => setView('ticket')} style={{ padding: '10px 18px', fontSize: '12px', fontWeight: 700, borderRadius: '10px' }}>
                    ➕ Создать тикет
                  </button>
                </div>
              ) : (
                myTickets.map(t => {
                  const lastMsg = t.messages?.[t.messages.length - 1];
                  const statusLabel = t.status === 'answered' ? '💬 Есть ответ' : t.status === 'closed' ? '🔒 Закрыт' : '🟢 Открыт';
                  const statusColor = t.status === 'answered' ? '#00e699' : t.status === 'closed' ? '#8a8f99' : '#ffcc00';
                  return (
                    <div
                      key={t.id}
                      onClick={() => openTicketChat(t.id)}
                      style={{
                        background: t.unreadByUser > 0 ? 'rgba(0,230,153,0.06)' : 'rgba(255,255,255,0.03)',
                        border: t.unreadByUser > 0 ? '1px solid rgba(0,230,153,0.35)' : '1px solid rgba(255,255,255,0.07)',
                        borderRadius: '14px', padding: '12px 14px', cursor: 'pointer',
                        display: 'flex', flexDirection: 'column', gap: '6px'
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{ fontSize: '12px', fontWeight: 800, color: '#fff' }}>{t.topic}</span>
                          <span style={{ fontSize: '10px', color: '#8a8f99', fontFamily: 'monospace' }}>{t.id}</span>
                        </div>
                        <span style={{ fontSize: '10px', fontWeight: 700, color: statusColor }}>
                          {statusLabel}{t.unreadByUser > 0 ? ` (+${t.unreadByUser})` : ''}
                        </span>
                      </div>
                      {lastMsg && (
                        <div style={{ fontSize: '12px', color: '#b0b5c0', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {lastMsg.sender === 'admin' ? '🛡 Поддержка: ' : 'Вы: '}{lastMsg.text}
                        </div>
                      )}
                      <div style={{ fontSize: '10px', color: '#6b7280' }}>
                        {new Date(t.updatedAt || t.createdAt).toLocaleString('ru-RU')}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* ───── TICKET CHAT VIEW ───── */}
          {view === 'chat' && activeTicket && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', flex: 1, minHeight: '340px' }}>
              {/* Chat top bar */}
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
                background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)',
                borderRadius: '12px', padding: '8px 12px', flexShrink: 0
              }}>
                <button type="button" className="preset-btn" onClick={() => { setView('tickets'); loadMyTickets(); }}
                  style={{ padding: '5px 10px', fontSize: '11px', width: 'auto' }}>
                  ← Назад
                </button>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: '12px', fontWeight: 800, color: '#fff', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {activeTicket.topic}
                  </div>
                  <div style={{ fontSize: '10px', color: '#8a8f99' }}>{activeTicket.id}</div>
                </div>
                <span style={{
                  fontSize: '10px', fontWeight: 700, padding: '3px 8px', borderRadius: '6px',
                  background: activeTicket.status === 'closed' ? 'rgba(255,255,255,0.07)' : activeTicket.status === 'answered' ? 'rgba(0,230,153,0.15)' : 'rgba(255,204,0,0.15)',
                  color: activeTicket.status === 'closed' ? '#8a8f99' : activeTicket.status === 'answered' ? '#00e699' : '#ffcc00'
                }}>
                  {activeTicket.status === 'closed' ? '🔒 Закрыт' : activeTicket.status === 'answered' ? '💬 Отвечен' : '🟢 Открыт'}
                </span>
              </div>

              {/* Messages */}
              <div style={{
                flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px',
                padding: '6px 2px', maxHeight: '320px'
              }}>
                {(activeTicket.messages || []).map((m: any) => {
                  const isUser = m.sender === 'user';
                  return (
                    <div key={m.id} style={{
                      display: 'flex', flexDirection: 'column',
                      alignItems: isUser ? 'flex-end' : 'flex-start'
                    }}>
                      <div style={{
                        maxWidth: '85%', padding: '9px 12px', borderRadius: '14px',
                        borderBottomRightRadius: isUser ? '4px' : '14px',
                        borderBottomLeftRadius: isUser ? '14px' : '4px',
                        background: isUser ? 'rgba(0, 230, 153, 0.16)' : 'rgba(255, 255, 255, 0.07)',
                        border: isUser ? '1px solid rgba(0, 230, 153, 0.35)' : '1px solid rgba(255, 255, 255, 0.1)',
                        color: '#fff', fontSize: '12.5px', lineHeight: '1.45', wordBreak: 'break-word', whiteSpace: 'pre-wrap'
                      }}>
                        {!isUser && (
                          <div style={{ fontSize: '10px', fontWeight: 800, color: '#00e699', marginBottom: '3px' }}>
                            🛡 {m.senderName || 'Поддержка'}
                          </div>
                        )}
                        {m.text}
                        <div style={{ fontSize: '9.5px', color: 'rgba(255,255,255,0.45)', textAlign: 'right', marginTop: '4px' }}>
                          {new Date(m.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
                        </div>
                      </div>
                    </div>
                  );
                })}
                <div ref={chatEndRef} />
              </div>

              {/* Input or Closed banner */}
              {activeTicket.status === 'closed' ? (
                <div style={{
                  textAlign: 'center', fontSize: '11.5px', color: '#8a8f99', padding: '10px',
                  background: 'rgba(255,255,255,0.03)', borderRadius: '10px'
                }}>
                  🔒 Обращение закрыто. При необходимости создайте новый тикет.
                </div>
              ) : (
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0, paddingTop: '4px' }}>
                  <input
                    type="text"
                    value={chatInput}
                    onChange={e => setChatInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSendChatReply(); } }}
                    placeholder="Напишите сообщение..."
                    maxLength={2000}
                    style={{
                      flex: 1, background: 'rgba(255,255,255,0.05)',
                      border: '1px solid rgba(255,255,255,0.12)', borderRadius: '12px',
                      color: '#fff', fontSize: '13px', padding: '10px 12px', outline: 'none'
                    }}
                  />
                  <button
                    type="button"
                    className="banner-btn"
                    onClick={handleSendChatReply}
                    disabled={chatSending || !chatInput.trim()}
                    style={{
                      width: 'auto', padding: '10px 14px', borderRadius: '12px',
                      opacity: (chatSending || !chatInput.trim()) ? 0.5 : 1
                    }}
                  >
                    <SendIcon size={15} color="#05140d" />
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ───── CREATE TICKET VIEW ───── */}
          {view === 'ticket' && (
            <>
              {/* User card */}
              <div style={{
                background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)',
                borderRadius: '14px', padding: '10px 14px',
                display: 'flex', alignItems: 'center', justifyContent: 'space-between'
              }}>
                <div>
                  <div style={{ fontSize: '11px', color: '#8a8f99' }}>Отправитель</div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#fff' }}>{userName} · ID: {currentUserId}</div>
                </div>
                <span style={{ fontSize: '10px', background: 'rgba(0,230,153,0.15)', color: '#00e699', padding: '2px 8px', borderRadius: '4px', fontWeight: 600 }}>
                  🟢 Онлайн
                </span>
              </div>

              {/* Topic select */}
              <div>
                <div style={{ fontSize: '11px', fontWeight: 800, color: '#8a8f99', textTransform: 'uppercase', marginBottom: '8px', letterSpacing: '0.5px' }}>
                  ТЕМА ОБРАЩЕНИЯ
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {SUPPORT_TOPICS.map(t => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTicketTopic(t.id)}
                      style={{
                        padding: '7px 11px', borderRadius: '10px', fontSize: '12px', fontWeight: 700,
                        border: ticketTopic === t.id ? '1px solid #00e699' : '1px solid rgba(255,255,255,0.08)',
                        background: ticketTopic === t.id ? 'rgba(0,230,153,0.12)' : 'rgba(255,255,255,0.03)',
                        color: ticketTopic === t.id ? '#00e699' : '#fff', cursor: 'pointer', transition: 'all 0.15s'
                      }}
                    >
                      {t.icon} {t.title}
                    </button>
                  ))}
                </div>
              </div>

              {/* Message textarea */}
              <div>
                <div style={{ fontSize: '11px', fontWeight: 800, color: '#8a8f99', textTransform: 'uppercase', marginBottom: '8px', letterSpacing: '0.5px' }}>
                  СООБЩЕНИЕ
                </div>
                <textarea
                  value={ticketMessage}
                  onChange={e => setTicketMessage(e.target.value)}
                  placeholder="Опишите вашу проблему подробно..."
                  maxLength={2000}
                  rows={5}
                  style={{
                    width: '100%', background: 'rgba(255,255,255,0.04)',
                    border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px',
                    color: '#fff', fontSize: '13px', padding: '12px 14px',
                    resize: 'none', outline: 'none', fontFamily: 'inherit',
                    lineHeight: '1.5', boxSizing: 'border-box',
                    transition: 'border-color 0.15s'
                  }}
                  onFocus={e => e.target.style.borderColor = 'rgba(0,230,153,0.4)'}
                  onBlur={e => e.target.style.borderColor = 'rgba(255,255,255,0.1)'}
                />
                <div style={{ fontSize: '11px', color: '#8a8f99', textAlign: 'right', marginTop: '4px' }}>
                  {ticketMessage.length}/2000
                </div>
              </div>

              {/* Send button */}
              <button
                type="button"
                className="banner-btn"
                onClick={handleSendTicket}
                disabled={ticketSending || ticketMessage.trim().length < 3}
                style={{
                  width: '100%', padding: '13px', fontSize: '13px', fontWeight: 800,
                  borderRadius: '12px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
                  opacity: (ticketSending || ticketMessage.trim().length < 3) ? 0.5 : 1
                }}
              >
                {ticketSending ? (
                  <span>Отправка...</span>
                ) : (
                  <>
                    <SendIcon size={15} color="#05140d" />
                    <span>Открыть тикет</span>
                  </>
                )}
              </button>

              <div style={{ fontSize: '11px', color: '#8a8f99', textAlign: 'center', lineHeight: '1.4' }}>
                После отправки откроется чат с поддержкой прямо в приложении.
              </div>
            </>
          )}

        </div>
      </div>
    </div>
  );
}
