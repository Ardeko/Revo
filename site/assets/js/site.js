/* ardio.site — nav state, scroll reveal, card spotlight and the equalizer.
   No dependencies. Everything respects prefers-reduced-motion. */
(() => {
    'use strict';
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Nav: glass background once the page scrolls.
    const nav = document.getElementById('nav');
    const onScroll = () => nav.classList.toggle('is-scrolled', scrollY > 24);
    addEventListener('scroll', onScroll, { passive: true }); onScroll();

    // Reveal on scroll, once.
    const items = document.querySelectorAll('.reveal');
    if (reduced || !('IntersectionObserver' in window)) items.forEach(el => el.classList.add('is-in'));
    else {
        const io = new IntersectionObserver(entries => entries.forEach(e => { if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); } }), { rootMargin: '0px 0px -8% 0px' });
        items.forEach(el => io.observe(el));
    }

    // Spotlight follows the pointer inside a card.
    document.addEventListener('pointermove', event => {
        const card = event.target.closest?.('[data-spotlight]');
        if (!card) return;
        const box = card.getBoundingClientRect();
        card.style.setProperty('--mx', (event.clientX - box.left) + 'px');
        card.style.setProperty('--my', (event.clientY - box.top) + 'px');
    }, { passive: true });

    // Equalizer: mirrored bars from layered sines, so it reads as a voice.
    document.querySelectorAll('canvas[data-eq]').forEach(canvas => {
        const ctx = canvas.getContext('2d'), bars = Number(canvas.dataset.eq) || 48;
        let width = 0, height = 0, visible = false, last = 0, time = 3;
        const size = () => {
            const dpr = Math.min(2, devicePixelRatio || 1), box = canvas.getBoundingClientRect();
            width = box.width; height = box.height;
            canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        const draw = () => {
            ctx.clearRect(0, 0, width, height);
            if (width < bars * 4) return;
            const gap = 3, w = (width - gap * (bars - 1)) / bars, mid = height / 2;
            const grad = ctx.createLinearGradient(0, 0, width, 0);
            grad.addColorStop(0, 'rgba(214,222,236,.9)'); grad.addColorStop(.45, 'rgba(143,125,255,.95)'); grad.addColorStop(1, 'rgba(63,224,210,.9)');
            ctx.fillStyle = grad;
            for (let i = 0; i < bars; i++) {
                const p = i / (bars - 1), env = Math.sin(p * Math.PI) ** .8;
                const wave = .5 + .5 * Math.sin(time * 2.1 + i * .55) * Math.sin(time * .9 + i * .21 + 1.3);
                const h = Math.max(2.5, (.14 + .86 * wave * (.45 + .55 * Math.sin(time * 1.3 + i * .9) ** 2)) * env * height);
                ctx.globalAlpha = .35 + .65 * env;
                ctx.beginPath(); ctx.roundRect(i * (w + gap), mid - h / 2, w, h, Math.max(0, Math.min(w / 2, 2))); ctx.fill();
            }
            ctx.globalAlpha = 1;
        };
        const loop = now => {
            requestAnimationFrame(loop);
            if (!visible || document.hidden || reduced || now - last < 33) return;
            if (last) time += (now - last) / 1000;
            last = now; draw();
        };
        new ResizeObserver(() => { size(); draw(); }).observe(canvas);
        new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (!visible) last = 0; }).observe(canvas);
        size(); draw(); requestAnimationFrame(loop);
    });
})();
