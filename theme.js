// 選んだ配色を、画面が出る前に当てる（切り替わりのちらつきを防ぐ）
function setTheme(t) {
  document.documentElement.dataset.theme = t === 'light' ? 'light' : 'dark';
  document.querySelector('meta[name=theme-color]').content = t === 'light' ? '#ffffff' : '#1b2233';
}
try { setTheme((JSON.parse(localStorage.getItem('soufu.ui')) || {}).theme); } catch (e) { setTheme('dark'); }
