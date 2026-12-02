# Headless Chrome (own temporary profile) with touch emulation: real multi-touch through CDP, then a dialog check
import asyncio, json, sys
from playwright.async_api import async_playwright
URL = sys.argv[1]
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(channel='chrome', headless=True, args=['--autoplay-policy=user-gesture-required'])
        ctx = await b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=3, has_touch=True, is_mobile=True, user_agent='Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1')
        page = await ctx.new_page(); errs = []
        page.on('response', lambda r: errs.append('HTTP %d %s' % (r.status, r.url)) if r.status >= 400 else None); page.on('pageerror', lambda e: errs.append('pageerror ' + str(e))); page.on('console', lambda m: errs.append('console ' + m.text) if m.type == 'error' else None)
        await page.goto(URL)
        await page.wait_for_function('window.r12Web && r12Web.game && r12Web.game.homeOptionsReadyBN', timeout=120000)
        cdp = await ctx.new_cdp_session(page)
        async def touch(t, pts): await cdp.send('Input.dispatchTouchEvent', {'type': t, 'touchPoints': [{'x': x, 'y': y, 'id': i} for i, x, y in pts]})
        async def tap(x, y): await touch('touchStart', [(1, x, y)]); await touch('touchEnd', [])
        async def btn(expr): return await page.evaluate('(() => { const b = %s; return b && [b.x + b.w / 2, b.y + b.h / 2] })()' % expr)
        print('label', await page.evaluate('r12Web.env.window.dirtyRedrawStateBN.label()'), await page.evaluate('[innerWidth, innerHeight, devicePixelRatio]'))
        await tap(*await btn("r12Web.game.getStartActionButtons().find(b => b.id === 'startGame')"))
        await page.wait_for_function("!r12Web.game.roundStarting && !r12Web.game.roundLoading591 && ['prep','hunt'].includes(r12Web.game.state)", timeout=120000)
        await asyncio.sleep(1)
        st = "JSON.stringify({x: Math.round(r12Web.game.player.x), y: Math.round(r12Web.game.player.y), menu: r12Web.game.sessionMenuOpen, audio: r12Web.env.window.gameSound.context && r12Web.env.window.gameSound.context.state, canvas: [r12Web.game.canvas.width, r12Web.game.canvas.height]})"
        print('start', await page.evaluate(st))
        await touch('touchStart', [(1, 73, 740)]); await touch('touchMove', [(1, 110, 715)])
        await asyncio.sleep(1.2); print('joystick held', await page.evaluate(st))
        await touch('touchStart', [(1, 110, 715), (2, 237, 762)]); await touch('touchEnd', [(1, 110, 715)])
        await asyncio.sleep(1.0); print('second finger tapped a button while joystick held', await page.evaluate(st), await page.evaluate("JSON.stringify(Object.keys(r12Web.game.player).filter(k => /auto|task|gather/i.test(k)).map(k => k + '=' + String(r12Web.game.player[k]).slice(0, 30)))"))
        await touch('touchEnd', []); await asyncio.sleep(0.5); a = await page.evaluate('[r12Web.game.player.x, r12Web.game.player.y]')
        print('released', a)
        await page.screenshot(path=sys.argv[2])
        # pause menu -> 退出游戏 shows a wx.showModal
        await page.evaluate("r12Web.game.sessionMenuOpen = true"); await asyncio.sleep(0.5)
        bt = await page.evaluate("JSON.stringify((r12Web.game.getSessionMenuButtons ? r12Web.game.getSessionMenuButtons() : []).map(b => [b.id, b.text, Math.round(b.x + b.w / 2), Math.round(b.y + b.h / 2)]))")
        print('menu buttons', bt[:400])
        await tap(195, 627); await asyncio.sleep(0.8)
        print('modal', await page.evaluate("document.querySelector('.r12box') && document.querySelector('.r12box').innerText"))
        await page.screenshot(path=sys.argv[2].replace('.png', '-modal.png'))
        if await page.query_selector('.r12box'):
            await page.tap('.r12box button >> nth=0'); await asyncio.sleep(0.5)
            print('after cancel', await page.evaluate("document.querySelector('.r12box') === null"), await page.evaluate(st))
        print('errors', errs)
        await b.close()
asyncio.run(main())
