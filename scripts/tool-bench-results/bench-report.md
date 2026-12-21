# Tool-emulation benchmark

format: ashna-tools/1 · trials: 189 · models: 7

| model | call trials | block% | json% | name% | schema% | wire% | roundtrip | leaks | spurious |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ashna-x1 | 18 | 67 | 67 | 67 | 67 | 67 | 3/3 | 0 | 0 |
| glm-5.3 | 18 | 56 | 56 | 56 | 56 | 56 | 3/3 | 0 | 0 |
| glm-5.3-flash | 18 | 50 | 39 | 39 | 39 | 39 | 2/3 | 2 | 0 |
| kimi-k2.7-code | 18 | 67 | 67 | 67 | 67 | 67 | 3/3 | 0 | 0 |
| deepseek-v4.1-flash | 18 | 61 | 61 | 61 | 61 | 61 | 1/3 | 0 | 0 |
| gpt-4.1-nano | 18 | 0 | 0 | 0 | 0 | 0 | 0/3 | 0 | 0 |
| claude-opus-5 | 18 | 22 | 22 | 22 | 22 | 22 | 0/3 | 0 | 0 |

```json
["ashna-x1","kimi-k2.7-code","deepseek-v4.1-flash"]
```
