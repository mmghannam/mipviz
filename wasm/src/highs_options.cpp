// The C API exposes option bounds but omits descriptions and advanced flags.
// Read the records of the same Highs instance used for option validation.
#include "Highs.h"

using Emit = void (*)(void*, const char*, const char*, int, const char*,
                      double, double, double, const char*);

extern "C" void mipviz_collect_highs_options(const Highs* highs, void* context, Emit emit) {
    for (const auto* record : highs->getOptions().records) {
        auto add = [&](const char* kind, double value, double lower, double upper,
                       const char* text = nullptr) {
            emit(context, record->name.c_str(), record->description.c_str(),
                 record->advanced, kind, value, lower, upper, text);
        };
        switch (record->type) {
            case HighsOptionType::kBool:
                add("bool", static_cast<const OptionRecordBool*>(record)->default_value, 0, 1);
                break;
            case HighsOptionType::kInt: {
                const auto* p = static_cast<const OptionRecordInt*>(record);
                add("int", p->default_value, p->lower_bound, p->upper_bound);
                break;
            }
            case HighsOptionType::kDouble: {
                const auto* p = static_cast<const OptionRecordDouble*>(record);
                add("real", p->default_value, p->lower_bound, p->upper_bound);
                break;
            }
            case HighsOptionType::kString:
                add("string", 0, 0, 0, static_cast<const OptionRecordString*>(record)->default_value.c_str());
                break;
        }
    }
}
