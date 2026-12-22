/**
 * dsh-plugin-task-ledger — Client half (v0.3.0).
 *
 * One surface only: the composer "+" menu entry 「任务清单」 (command "tasks"),
 * which opens a popup listing every list in the global ledger. The task panel
 * above the composer is DSH's own native 任务 (todo_write) panel; the Host half
 * mirrors the ledger into native `todo/write` events so that panel shows the
 * same progress. No custom dock bar is registered.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-task-ledger',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement
    var module = { exports: {} }
    var exports = module.exports

    function isZh() {
      try {
        var lang = typeof navigator !== 'undefined' && navigator.language ? String(navigator.language) : 'zh'
        return !lang || lang.toLowerCase().indexOf('zh') === 0
      } catch (e) {
        return true
      }
    }
    function text(zh, en) {
      return isZh() ? zh : en
    }

    function TaskListIcon(props) {
      var size = (props && (props.size || props.width)) || 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M2.5 4.2l1 1 2-2.2M2.5 8.2l1 1 2-2.2M2.5 12.2l1 1 2-2.2',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M7.6 4h5.9M7.6 8h5.9M7.6 12h5.9',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round',
        }),
      )
    }

    function fetchSummary(signal) {
      return fetch('/task-ledger/api/summary', {
        method: 'GET', headers: { accept: 'application/json' }, signal: signal,
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      }).then(function (data) {
        if (!data || !Array.isArray(data.lists)) throw new Error('bad payload')
        return data
      })
    }

    function buildOptions(lists) {
      var order = { active: 0, completed: 1, stopped: 2 }
      var sorted = lists.slice().sort(function (a, b) {
        var da = order[a.status] == null ? 3 : order[a.status]
        var db = order[b.status] == null ? 3 : order[b.status]
        if (da !== db) return da - db
        return (b.updatedAt || 0) - (a.updatedAt || 0)
      })
      var firstActiveId = null
      for (var i = 0; i < sorted.length; i += 1) {
        if (sorted[i].status === 'active') { firstActiveId = sorted[i].id; break }
      }
      return sorted.map(function (list) {
        var preview = (list.items || []).map(function (item) {
          return (item.status === 'done' ? '✓ ' : '· ') + item.title
        }).slice(0, 4).join('  ')
        var groupLabel = list.status === 'active'
          ? text('进行中', 'Active')
          : list.status === 'completed' ? text('已完成', 'Completed') : text('已中止', 'Stopped')
        return {
          id: String(list.id),
          label: (list.done || 0) + '/' + (list.total || 0) + '  ' + list.title,
          detail: preview || (list.status === 'active' ? text('进行中', 'Active') : text('已结束', 'Ended')),
          group: { name: String(list.status || 'active'), label: groupLabel },
          active: list.id === firstActiveId,
        }
      })
    }

    exports.inject = ['commandUi']
    exports.apply = function (ctx) {
      try {
        ctx.effect(function () {
          return ctx.commandUi.register({
            name: 'tasks',
            label: function () { return text('任务清单', 'Task list') },
            description: function () { return text('查看全局任务清单与进度', 'View the global task list and progress') },
            icon: TaskListIcon,
            available: function () { return true },
            ui: {
              kind: 'popupSelect',
              searchMode: 'substring',
              searchLabels: function () {
                return {
                  placeholder: text('搜索任务清单…', 'Search task lists…'),
                  empty: text('还没有任务清单', 'No task lists yet'),
                  noResults: text('没有匹配项', 'No matches'),
                }
              },
              options: function (session, signal) {
                return fetchSummary(signal).then(function (data) { return buildOptions(data.lists) })
              },
              onSelect: function () { /* read-only overview; popup closes itself */ },
            },
          })
        }, 'task-ledger: tasks command')
      } catch (error) { /* menu unavailable in this build */ }
    }

    exports._internal = { buildOptions: buildOptions, TaskListIcon: TaskListIcon }
    return module.exports
  },
})
