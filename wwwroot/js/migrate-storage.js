// REVO -> Ardio geçişi: eski "revo_*" / "revoAvatar" anahtarlarını bir kez yeni adlara taşır.
(function () {
    try {
        [localStorage, sessionStorage].forEach(function (store) {
            Object.keys(store).forEach(function (k) {
                var m = /^revo([_A-Z].*)$/.exec(k);
                if (!m) return;
                var nk = 'ardio' + m[1];
                if (store.getItem(nk) === null) store.setItem(nk, store.getItem(k));
                store.removeItem(k);
            });
        });
    } catch (e) { /* depolama kapalıysa sessizce geç */ }
})();
