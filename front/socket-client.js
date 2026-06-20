const socket = io(); // سيتصل تلقائياً بنفس دومين Render
socket.on('data-changed', (data) => {
    console.log('📡 تحديث لحظي مستلم:', data);
    if (typeof syncWithServerRealtime === 'function') {
        syncWithServerRealtime(data);
    }
});
