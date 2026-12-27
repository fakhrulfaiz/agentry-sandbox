const about = new URLSearchParams(location.search)
document.getElementById('what').textContent = about.get('what')
if (about.has('number')) document.getElementById('number').textContent = about.get('number')
const yes = document.getElementById('yes')
yes.onclick = () => link.answer(true)
// A click that was already on its way when this window came up must not answer it.
setTimeout(() => { yes.disabled = false }, 1500)
document.getElementById('no').onclick = () => link.answer(false)
