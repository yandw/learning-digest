const views = [...document.querySelectorAll('.views a')];
const panels = [...document.querySelectorAll('.panel')];
const lines = [...document.querySelectorAll('.line')];
const search = document.querySelector('#search');
const bilingual = document.querySelector('#bilingual');
const searchEmpty = document.querySelector('#search-empty');
const noteForm = document.querySelector('#note-form');
const noteInput = document.querySelector('#note');
const noteStatus = document.querySelector('#note-status');
const resume = document.querySelector('#resume');
let position = document.querySelector('#line-feedback');

document.querySelector('.transcript-controls').hidden = false;
noteForm.hidden = false;

function filterTranscript() {
  const query = search.value.trim().toLowerCase();
  for (const line of lines) {
    const original = line.querySelector('p');
    const translation = line.querySelector('.translation');
    translation.hidden = !bilingual.checked;
    const text = bilingual.checked ? original.textContent + translation.textContent : original.textContent;
    line.hidden = !text.toLowerCase().includes(query);
  }
  searchEmpty.hidden = lines.some(line => !line.hidden);
}

function openView(hash) {
  const line = lines.find(item => '#' + item.id === hash);
  const active = line ? '#transcript' : views.find(view => view.hash === hash)?.hash ?? '#summary';

  for (const panel of panels) panel.hidden = '#' + panel.id !== active;
  for (const view of views) {
    if (view.hash === active) view.setAttribute('aria-current', 'true');
    else view.removeAttribute('aria-current');
  }

  if (line) {
    position = line;
    search.value = '';
    filterTranscript();
    const timestamp = line.querySelector('h4').textContent;
    document.querySelector('#position').textContent = timestamp + ' / 18:00';
    document.querySelector('#note-position').textContent = timestamp;
    document.querySelector('#course-progress').value = Number(line.dataset.seconds);
    resume.hash = line.id;
    line.focus({ preventScroll: true });
    line.scrollIntoView({ block: 'nearest' });
  }
}

document.addEventListener('click', event => {
  const link = event.target.closest('.views a, [data-cite]');
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (location.hash !== link.hash) history.pushState(null, '', link.hash);
  openView(link.hash);
});

window.addEventListener('hashchange', () => openView(location.hash));
search.addEventListener('input', filterTranscript);
bilingual.addEventListener('change', filterTranscript);

noteForm.addEventListener('submit', event => {
  event.preventDefault();
  const text = noteInput.value.trim();
  if (!text) {
    noteStatus.textContent = '请先输入笔记内容。';
    noteInput.focus();
    return;
  }

  const item = document.createElement('li');
  const paragraph = document.createElement('p');
  const citation = document.createElement('a');
  paragraph.textContent = text;
  citation.href = '#' + position.id;
  citation.dataset.cite = '';
  citation.className = 'time';
  citation.textContent = position.querySelector('h4').textContent;
  citation.setAttribute('aria-label', '定位笔记原文，' + citation.textContent);
  item.append(paragraph, citation);
  document.querySelector('#note-list').append(item);
  noteForm.reset();
  noteStatus.textContent = '已添加笔记。刷新页面后将重置。';
});

openView(location.hash);
