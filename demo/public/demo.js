const $ = selector => document.querySelector(selector);
const views = [...document.querySelectorAll('[data-view]')];
const panels = [...document.querySelectorAll('.panel')];
const search = $('#search');
const bilingual = $('#bilingual');
const noteForm = $('#note-form');
const noteStatus = $('#note-status');
let course;

function time(seconds) {
  return [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
}

function route(id, view) {
  return '?course=' + id + '#' + view;
}

function setPosition(index) {
  course.position = index;
  const timestamp = time(course.segments[index][0]);
  $('#position').textContent = timestamp + ' / ' + time(course.duration);
  $('#note-position').textContent = timestamp;
  const progress = $('#course-progress');
  progress.max = course.duration;
  progress.value = course.segments[index][0];
  progress.textContent = $('#position').textContent;
  $('#resume').href = route(course.id, 'line-' + index);
}

function citation(index, label) {
  const link = document.createElement('a');
  link.href = route(course.id, 'line-' + index);
  link.className = 'time';
  link.dataset.route = '';
  link.textContent = time(course.segments[index][0]);
  link.setAttribute('aria-label', label + '，' + link.textContent);
  return link;
}

function renderNotes() {
  $('#note-list').replaceChildren(...course.notes.map(([index, text]) => {
    const item = document.createElement('li');
    const paragraph = document.createElement('p');
    paragraph.textContent = text;
    item.append(paragraph, citation(index, '定位笔记原文'));
    return item;
  }));
  $('#note-count').textContent = course.notes.length;
}

function filterTranscript() {
  const query = search.value.trim().toLowerCase();
  let matches = 0;
  for (const [index, segment] of course.segments.entries()) {
    const [, title, , original, translation] = segment;
    const line = $('#line-' + index);
    line.querySelector('.translation').hidden = !bilingual.checked;
    const text = [title, original, bilingual.checked ? translation : ''].join(' ');
    line.hidden = !text.toLowerCase().includes(query);
    matches += Number(!line.hidden);
  }
  $('#search-empty').hidden = matches > 0;
}

function renderCourse() {
  $('#course-meta').textContent = course.source + ' / ' + course.topic;
  $('#course-title').textContent = course.title;
  $('#summary-title').textContent = course.summary;
  $('#takeaway').textContent = course.takeaway;
  $('#definition').textContent = course.definition.join('：');
  $('.explain').open = false;
  $('#restart').href = route(course.id, 'line-0');
  for (const view of views) view.href = route(course.id, view.dataset.view);
  for (const link of $('#course-list').children) {
    if (link.dataset.course === course.id) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }

  // Only the built-in fixtures are interpolated. Visitor notes are rendered as text.
  $('#digest-list').innerHTML = course.segments.map(([, title, takeaway]) =>
    '<li><div><strong>' + title + '</strong><p>' + takeaway + '</p></div></li>'
  ).join('');
  [...$('#digest-list').children].forEach((item, index) => item.append(citation(index, '回查总结原文')));
  $('#transcript-lines').innerHTML = course.segments.map(([seconds, , , original, translation], index) =>
    '<article id="line-' + index + '" class="line" tabindex="-1"><h4 class="time">' + time(seconds) +
    '</h4><div><p>' + original + '</p><p class="translation" lang="en">' + translation + '</p></div></article>'
  ).join('');
  search.value = '';
  filterTranscript();
  noteForm.reset();
  noteStatus.textContent = '演示笔记会在刷新后重置。';
  setPosition(course.position);
  renderNotes();
}

function showRoute() {
  const id = new URLSearchParams(location.search).get('course');
  const next = courses.find(item => item.id === id) ?? courses[0];
  const courseChanged = next !== course;
  if (courseChanged) {
    course = next;
    renderCourse();
  }

  let fragment = location.hash.slice(1);
  if (fragment === 'workflow' && !courseChanged) return;
  if (fragment === 'line-feedback') fragment = 'line-1';
  if (fragment === 'line-recall') fragment = 'line-0';
  if (fragment === 'line-spacing') fragment = 'line-2';
  const line = /^line-(\d+)$/.exec(fragment);
  const index = line ? Number(line[1]) : -1;
  const hasLine = Boolean(course.segments[index]);
  const active = hasLine ? 'transcript' : panels.find(panel => panel.id === fragment)?.id ?? 'summary';

  for (const panel of panels) panel.hidden = panel.id !== active;
  for (const view of views) {
    if (view.dataset.view === active) view.setAttribute('aria-current', 'true');
    else view.removeAttribute('aria-current');
  }

  if (hasLine) {
    search.value = '';
    filterTranscript();
    setPosition(index);
    const target = $('#line-' + index);
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest' });
  }
}

$('#course-count').textContent = courses.length + ' 门';
$('#course-list').innerHTML = courses.map(item =>
  '<a data-route data-course="' + item.id + '" href="' + route(item.id, 'summary') + '">' +
  '<strong>' + item.title + '</strong><span>' + item.source + ' / ' + time(item.duration) + '</span></a>'
).join('');
$('.views').hidden = false;
$('.course-links').hidden = false;

document.addEventListener('click', event => {
  const link = event.target.closest('a[data-route], a[data-view], #resume, #restart');
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (location.href !== link.href) history.pushState(null, '', link.href);
  showRoute();
});

window.addEventListener('popstate', showRoute);
search.addEventListener('input', filterTranscript);
bilingual.addEventListener('change', filterTranscript);

noteForm.addEventListener('submit', event => {
  event.preventDefault();
  const input = $('#note');
  const text = input.value.trim();
  if (!text) {
    noteStatus.textContent = '请先输入笔记内容。';
    input.focus();
    return;
  }

  course.notes.push([course.position, text]);
  renderNotes();
  noteForm.reset();
  noteStatus.textContent = '已添加笔记。刷新页面后将重置。';
});

showRoute();
