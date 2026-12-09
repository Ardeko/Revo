/* Ardio FX — spotlight pointer, parallax, count-up and the live equalizer.
   No dependencies. Everything idles when the tab is hidden, the element is off
   screen, or the user asked for reduced motion. */
(() => {
    'use strict';
    if (window.ArdioFx) return;
    const root = document.documentElement;
    const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || root.classList.contains('reduce-motion');

    // Spotlight: expose the pointer position inside the hovered card.
    document.addEventListener('pointermove', event => {
        const card = event.target.closest?.('[data-spotlight]');
        if (!card) return;
        const box = card.getBoundingClientRect();
        card.style.setProperty('--mx', (event.clientX - box.left) + 'px');
        card.style.setProperty('--my', (event.clientY - box.top) + 'px');
    }, { passive: true });

    // Parallax: -1…1 on the host, consumed by CSS as --px / --py.
    document.querySelectorAll('[data-parallax]').forEach(host => {
        let pending = false, x = 0, y = 0;
        window.addEventListener('pointermove', event => {
            x = event.clientX / innerWidth * 2 - 1; y = event.clientY / innerHeight * 2 - 1;
            if (pending || reduced()) return;
            pending = true;
            requestAnimationFrame(() => { pending = false; host.style.setProperty('--px', x.toFixed(3)); host.style.setProperty('--py', y.toFixed(3)); });
        }, { passive: true });
    });

    // Number roll: each digit is an odometer strip that spins into place.
    document.querySelectorAll('[data-count]').forEach(node => {
        const value = String(Number(node.dataset.count) || 0);
        if (reduced()) { node.textContent = value; return; }
        const strip = '0123456789'.split('').map(d => `<span>${d}</span>`).join('');
        node.innerHTML = `<span class="sr-only">${value}</span><span class="roll" aria-hidden="true">${value.split('').map(() => `<span class="roll__col"><span class="roll__strip">${strip}</span></span>`).join('')}</span>`;
        const cols = node.querySelectorAll('.roll__strip');
        requestAnimationFrame(() => requestAnimationFrame(() => value.split('').forEach((d, i) => {
            cols[i].style.transitionDelay = (i * 90 + 350) + 'ms';
            cols[i].style.transform = `translateY(${-Number(d) * 10}%)`;
        })));
    });

    // Equalizer: mirrored bars driven by layered sines, so it reads as a voice.
    document.querySelectorAll('canvas[data-eq]').forEach(canvas => {
        const ctx = canvas.getContext('2d');
        const bars = Number(canvas.dataset.eq) || 44;
        let visible = true, last = 0, time = Math.random() * 100, width = 0, height = 0;
        const size = () => {
            const dpr = Math.min(2, devicePixelRatio || 1), box = canvas.getBoundingClientRect();
            width = Math.max(1, box.width); height = Math.max(1, box.height);
            canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        const draw = () => {
            ctx.clearRect(0, 0, width, height);
            if (width < bars * 4) return; // hidden (display: none) or too narrow to draw
            const gap = 3, w = (width - gap * (bars - 1)) / bars, mid = height / 2;
            const grad = ctx.createLinearGradient(0, 0, width, 0);
            grad.addColorStop(0, 'rgba(214,222,236,.9)'); grad.addColorStop(.45, 'rgba(143,125,255,.95)'); grad.addColorStop(1, 'rgba(63,224,210,.9)');
            ctx.fillStyle = grad;
            for (let i = 0; i < bars; i++) {
                const p = i / (bars - 1);
                const envelope = Math.sin(p * Math.PI) ** 0.8;
                const wave = .5 + .5 * Math.sin(time * 2.1 + i * .55) * Math.sin(time * .9 + i * .21 + 1.3);
                const hgt = Math.max(2.5, (.14 + .86 * wave * (.45 + .55 * Math.sin(time * 1.3 + i * .9) ** 2)) * envelope * height);
                const x = i * (w + gap), r = Math.max(0, Math.min(w / 2, 2));
                ctx.globalAlpha = .35 + .65 * envelope;
                ctx.beginPath(); ctx.roundRect(x, mid - hgt / 2, w, hgt, r); ctx.fill();
            }
            ctx.globalAlpha = 1;
        };
        const loop = now => {
            requestAnimationFrame(loop);
            if (!visible || document.hidden || reduced() || now - last < 33) return;
            time += (now - last) / 1000 * (last ? 1 : 0); last = now; draw();
        };
        new ResizeObserver(() => { size(); draw(); }).observe(canvas);
        if ('IntersectionObserver' in window) new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; }).observe(canvas);
        size(); draw(); requestAnimationFrame(loop);
    });

    window.ArdioFx = { reduced };
})();
