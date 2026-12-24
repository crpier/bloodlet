#pragma once
#include <QObject>
#include <array>
#include <atomic>
#include <vector>

class Output final : public QObject {
    Q_OBJECT
  public:
    Output();
    ~Output() override;
    bool open();
    bool enqueue(quint64 at, const float *samples, int frames);
    static quint64 ticks();
    std::atomic<float> gain{0.65f};
    std::atomic<double> latency{0};
    std::atomic<quint64> rendered{0};
    std::atomic<quint64> delivered{0};
  signals:
    void failed();
    void interrupted();

  private:
    void write();
    struct pw_thread_loop *loop = nullptr;
    struct pw_stream *stream = nullptr;
    bool running = false;
    std::vector<float> ring;
    // Track filled intervals even when the station broadcasts digital silence.
    struct Span {
        quint64 begin, end;
    };
    std::array<Span, 32> filled{};
    size_t spans = 0;
    quint64 end = 0;
};
